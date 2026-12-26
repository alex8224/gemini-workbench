const std = @import("std");
const w = @import("zig_win.zig");
const c = w.c;
const a = w.a;

pub const WM_APP_TRAY: c.UINT = c.WM_APP + 1;
pub const WM_APP_DONE: c.UINT = c.WM_APP + 2;
pub const WM_APP_TIP: c.UINT = c.WM_APP + 3;

const IDM_STATUS: c.UINT_PTR = 1001;
const IDM_OPEN_LOGS: c.UINT_PTR = 1002;
const IDM_EXIT: c.UINT_PTR = 1003;
const IDM_LOCAL_FS: c.UINT_PTR = 1004;

const TRAY_UID: c.UINT = 1;
const ATTACH_PARENT_PROCESS: c.DWORD = 0xFFFF_FFFF;

extern "kernel32" fn AttachConsole(dwProcessId: c.DWORD) callconv(.c) c.BOOL;
extern "shell32" fn ExtractIconW(hInst: c.HINSTANCE, pszExeFileName: [*:0]const u16, nIconIndex: c.UINT) callconv(.c) c.HICON;

pub fn attachParentConsole() bool {
    return AttachConsole(ATTACH_PARENT_PROCESS) != 0;
}

pub fn showMessage(title: []const u8, body: []const u8, is_error: bool) void {
    const wt = w.wide(title) catch return;
    defer a.free(wt);
    const wb = w.wide(body) catch return;
    defer a.free(wb);
    const flags: c.UINT = if (is_error) (c.MB_OK | c.MB_ICONERROR) else (c.MB_OK | c.MB_ICONINFORMATION);
    _ = c.MessageBoxW(null, wb, wt, flags);
}

pub const TrayContext = struct {
    stopping: *std.atomic.Value(bool),
    logs_dir: []const u8,
    hwnd: c.HWND = null,
    hicon: c.HICON = null,
    owns_icon: bool = false,
    taskbar_created_msg: c.UINT = 0,
    status_buf: [128]u16 = std.mem.zeroes([128]u16),
    tip_lock: c.SRWLOCK = std.mem.zeroes(c.SRWLOCK),
    /// Current value of the persisted local-folder option, shown as a checkmark.
    local_fs: std.atomic.Value(bool) = .init(false),
    /// Persists a toggle; returns false when the option could not be stored, in
    /// which case the checkmark is left untouched.
    local_fs_sink: ?*const fn (enable: bool) bool = null,

    pub fn init(stopping: *std.atomic.Value(bool), logs_dir: []const u8, icon_exe: ?[]const u8) !*TrayContext {
        const ctx = try a.create(TrayContext);
        errdefer a.destroy(ctx);
        ctx.* = .{
            .stopping = stopping,
            .logs_dir = logs_dir,
        };
        ctx.setStatusText("Gemini Workbench V2 · 启动中");

        const hinst: c.HINSTANCE = c.GetModuleHandleW(null);
        const class_name = std.unicode.utf8ToUtf16LeStringLiteral("GeminiWorkbenchTrayWndV2");

        var wc = std.mem.zeroes(c.WNDCLASSEXW);
        wc.cbSize = @sizeOf(c.WNDCLASSEXW);
        wc.lpfnWndProc = wndProc;
        wc.hInstance = hinst;
        wc.lpszClassName = class_name;
        _ = c.RegisterClassExW(&wc);

        ctx.taskbar_created_msg = c.RegisterWindowMessageW(std.unicode.utf8ToUtf16LeStringLiteral("TaskbarCreated"));

        const hwnd = c.CreateWindowExW(
            0,
            class_name,
            std.unicode.utf8ToUtf16LeStringLiteral("Gemini Workbench V2"),
            0,
            0,
            0,
            0,
            0,
            null,
            null,
            hinst,
            @ptrCast(ctx),
        ) orelse return error.TrayWindowFailed;
        ctx.hwnd = hwnd;

        // Try extracting Gemini.exe's icon for a native tray look; fall back to standard app icon.
        if (icon_exe) |exe_path| {
            if (w.wide(exe_path)) |wpath| {
                defer a.free(wpath);
                const extracted = ExtractIconW(hinst, wpath, 0);
                if (extracted != null and @intFromPtr(extracted) > 1) {
                    ctx.hicon = extracted;
                    ctx.owns_icon = true;
                }
            } else |_| {}
        }
        if (ctx.hicon == null) {
            ctx.hicon = c.LoadIconW(null, @ptrFromInt(32512)); // IDI_APPLICATION
            ctx.owns_icon = false;
        }

        ctx.addIcon();
        return ctx;
    }

    pub fn deinit(self: *TrayContext) void {
        self.removeIcon();
        if (self.hwnd != null) {
            _ = c.DestroyWindow(self.hwnd);
            self.hwnd = null;
        }
        if (self.owns_icon and self.hicon != null) {
            _ = c.DestroyIcon(self.hicon);
        }
        a.destroy(self);
    }

    pub fn setStatusText(self: *TrayContext, utf8_text: []const u8) void {
        c.AcquireSRWLockExclusive(&self.tip_lock);
        defer c.ReleaseSRWLockExclusive(&self.tip_lock);
        self.status_buf = std.mem.zeroes([128]u16);
        const wtxt = w.wide(utf8_text) catch return;
        defer a.free(wtxt);
        const n = @min(wtxt.len, self.status_buf.len - 1);
        @memcpy(self.status_buf[0..n], wtxt[0..n]);
        self.status_buf[n] = 0;
    }

    pub fn updateTip(self: *TrayContext, utf8_text: []const u8) void {
        self.setStatusText(utf8_text);
        if (self.hwnd != null) {
            _ = c.PostMessageW(self.hwnd, WM_APP_TIP, 0, 0);
        }
    }

    pub fn notifyWorkerDone(self: *TrayContext) void {
        if (self.hwnd != null) {
            _ = c.PostMessageW(self.hwnd, WM_APP_DONE, 0, 0);
        }
    }

    pub fn setLocalFs(self: *TrayContext, enabled: bool) void {
        self.local_fs.store(enabled, .release);
    }

    fn fillNid(self: *TrayContext) c.NOTIFYICONDATAW {
        var nid = std.mem.zeroes(c.NOTIFYICONDATAW);
        nid.cbSize = @sizeOf(c.NOTIFYICONDATAW);
        nid.hWnd = self.hwnd;
        nid.uID = TRAY_UID;
        nid.uFlags = c.NIF_MESSAGE | c.NIF_ICON | c.NIF_TIP;
        nid.uCallbackMessage = WM_APP_TRAY;
        nid.hIcon = self.hicon;
        c.AcquireSRWLockExclusive(&self.tip_lock);
        defer c.ReleaseSRWLockExclusive(&self.tip_lock);
        @memcpy(nid.szTip[0..128], &self.status_buf);
        return nid;
    }

    fn addIcon(self: *TrayContext) void {
        var nid = self.fillNid();
        _ = c.Shell_NotifyIconW(c.NIM_ADD, &nid);
    }

    fn modifyIcon(self: *TrayContext) void {
        var nid = self.fillNid();
        _ = c.Shell_NotifyIconW(c.NIM_MODIFY, &nid);
    }

    fn removeIcon(self: *TrayContext) void {
        if (self.hwnd == null) return;
        var nid = std.mem.zeroes(c.NOTIFYICONDATAW);
        nid.cbSize = @sizeOf(c.NOTIFYICONDATAW);
        nid.hWnd = self.hwnd;
        nid.uID = TRAY_UID;
        _ = c.Shell_NotifyIconW(c.NIM_DELETE, &nid);
    }

    fn showContextMenu(self: *TrayContext, hwnd: c.HWND) void {
        const menu = c.CreatePopupMenu() orelse return;
        defer _ = c.DestroyMenu(menu);

        c.AcquireSRWLockExclusive(&self.tip_lock);
        const status_copy = self.status_buf;
        c.ReleaseSRWLockExclusive(&self.tip_lock);

        _ = c.AppendMenuW(menu, c.MF_STRING | c.MF_GRAYED, IDM_STATUS, &status_copy);
        _ = c.AppendMenuW(menu, c.MF_SEPARATOR, 0, null);
        const local_fs_flags: c.UINT = @bitCast(c.MF_STRING | if (self.local_fs.load(.acquire)) c.MF_CHECKED else @as(c_long, 0));
        _ = c.AppendMenuW(menu, local_fs_flags, IDM_LOCAL_FS, std.unicode.utf8ToUtf16LeStringLiteral("本地文件夹功能 (重启 Gemini 生效)"));
        _ = c.AppendMenuW(menu, c.MF_SEPARATOR, 0, null);
        _ = c.AppendMenuW(menu, c.MF_STRING, IDM_OPEN_LOGS, std.unicode.utf8ToUtf16LeStringLiteral("打开日志目录 (state\\logs)"));
        _ = c.AppendMenuW(menu, c.MF_SEPARATOR, 0, null);
        _ = c.AppendMenuW(menu, c.MF_STRING, IDM_EXIT, std.unicode.utf8ToUtf16LeStringLiteral("卸载增强并退出"));

        var pt: c.POINT = undefined;
        _ = c.GetCursorPos(&pt);
        _ = c.SetForegroundWindow(hwnd);
        _ = c.TrackPopupMenu(menu, c.TPM_RIGHTALIGN | c.TPM_BOTTOMALIGN | c.TPM_RIGHTBUTTON, pt.x, pt.y, 0, hwnd, null);
        _ = c.PostMessageW(hwnd, c.WM_NULL, 0, 0);
    }

    fn openLogs(self: *TrayContext) void {
        const wdir = w.wide(self.logs_dir) catch return;
        defer a.free(wdir);
        _ = c.ShellExecuteW(null, std.unicode.utf8ToUtf16LeStringLiteral("open"), wdir, null, null, c.SW_SHOWNORMAL);
    }

    pub fn runMessageLoop(_: *TrayContext) void {
        var msg: c.MSG = undefined;
        while (c.GetMessageW(&msg, null, 0, 0) > 0) {
            _ = c.TranslateMessage(&msg);
            _ = c.DispatchMessageW(&msg);
        }
    }
};

fn getCtx(hwnd: c.HWND) ?*TrayContext {
    const raw = c.GetWindowLongPtrW(hwnd, c.GWLP_USERDATA);
    if (raw == 0) return null;
    return @ptrFromInt(@as(usize, @bitCast(raw)));
}

fn wndProc(hwnd: c.HWND, msg: c.UINT, wparam: c.WPARAM, lparam: c.LPARAM) callconv(.c) c.LRESULT {
    if (msg == c.WM_NCCREATE) {
        const cs: *c.CREATESTRUCTW = @ptrFromInt(@as(usize, @bitCast(lparam)));
        _ = c.SetWindowLongPtrW(hwnd, c.GWLP_USERDATA, @bitCast(@intFromPtr(cs.lpCreateParams)));
        return c.DefWindowProcW(hwnd, msg, wparam, lparam);
    }
    const ctx = getCtx(hwnd) orelse return c.DefWindowProcW(hwnd, msg, wparam, lparam);

    if (ctx.taskbar_created_msg != 0 and msg == ctx.taskbar_created_msg) {
        ctx.addIcon();
        return 0;
    }

    switch (msg) {
        WM_APP_TRAY => {
            const event: c.UINT = @intCast(lparam & 0xFFFF);
            if (event == c.WM_RBUTTONUP or event == c.WM_CONTEXTMENU or event == c.WM_LBUTTONUP) {
                ctx.showContextMenu(hwnd);
            }
            return 0;
        },
        WM_APP_TIP => {
            ctx.modifyIcon();
            return 0;
        },
        WM_APP_DONE => {
            c.PostQuitMessage(0);
            return 0;
        },
        c.WM_COMMAND => {
            const cmd_id: c.UINT_PTR = @intCast(wparam & 0xFFFF);
            if (cmd_id == IDM_OPEN_LOGS) {
                ctx.openLogs();
            } else if (cmd_id == IDM_LOCAL_FS) {
                const want = !ctx.local_fs.load(.acquire);
                if (ctx.local_fs_sink) |sink| {
                    if (sink(want)) {
                        ctx.setLocalFs(want);
                        ctx.updateTip(if (want) "Gemini Workbench V2 · 本地文件夹已启用 (重启 Gemini)" else "Gemini Workbench V2 · 本地文件夹已关闭 (重启 Gemini)");
                    }
                }
            } else if (cmd_id == IDM_EXIT) {
                ctx.updateTip("Gemini Workbench V2 · 正在卸载…");
                ctx.stopping.store(true, .release);
            }
            return 0;
        },
        c.WM_QUERYENDSESSION => {
            ctx.stopping.store(true, .release);
            return 1;
        },
        c.WM_ENDSESSION, c.WM_CLOSE => {
            ctx.stopping.store(true, .release);
            return 0;
        },
        else => return c.DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}
