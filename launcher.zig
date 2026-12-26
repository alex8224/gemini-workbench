const std = @import("std");
const w = @import("zig_win.zig");
const adapter = @import("zig_adapter.zig");
const cdp = @import("zig_cdp.zig");
const gui = @import("zig_gui.zig");
const c = w.c;
const a = w.a;
const script = @embedFile("auto_allow.js") ++ "\n;\n" ++ @embedFile("ui_workbench_v2.js") ++ "\n;\n" ++ @embedFile("steer_queue.js");
const dispose_script = "window.__geminiSteerQueueV1?.dispose?.();window.__geminiWorkbenchV1?.dispose?.();window.__geminiAutoAllowV1?.dispose?.();";
var stopping: std.atomic.Value(bool) = .init(false);
var has_console: bool = false;
/// Gemini 1.27.4+ reads this variable in its main process (`Ln()` in app.asar)
/// as the ENABLE_LOCAL_FILE_SYSTEM flag, which unlocks connected local folders.
/// The launcher owns the value so the feature can be switched per launch
/// instead of through a user-wide environment variable.
const local_fs_env = "GEMINI_ENABLE_LOCAL_FILE_SYSTEM";
/// Serialises journal writes: the worker thread polls while the tray thread may
/// record an option change. `Journal` is copied by value, so the lock is global.
var journal_lock: c.SRWLOCK = std.mem.zeroes(c.SRWLOCK);
/// State directory and journal of the running instance, published so the tray
/// callback can persist a toggle without a pointer plumbed through the GUI.
var options_state_dir: []const u8 = "";
var journal_sink: ?*Journal = null;
/// Launcher options persisted in state/options.json so a tray toggle survives
/// restarts. Unreadable, empty or foreign files fall back to the defaults.
const Options = struct {
    local_fs: bool = false,

    fn encode(self: Options) ![]u8 {
        return std.fmt.allocPrint(a, "{{\"schema\":1,\"local_file_system\":{s}}}\n", .{if (self.local_fs) "true" else "false"});
    }
    fn parse(text: []const u8) Options {
        const Stored = struct { local_file_system: bool = false };
        const parsed = std.json.parseFromSlice(Stored, a, text, .{ .ignore_unknown_fields = true }) catch return .{};
        defer parsed.deinit();
        return .{ .local_fs = parsed.value.local_file_system };
    }
    fn load(state_dir: []const u8) Options {
        const path = w.join(state_dir, "options.json") catch return .{};
        defer a.free(path);
        const text = w.read(path, 4096) catch return .{};
        defer a.free(text);
        return parse(text);
    }
    fn save(state_dir: []const u8, self: Options) !void {
        const path = try w.join(state_dir, "options.json");
        defer a.free(path);
        const temp = try w.join(state_dir, "options.json.tmp");
        defer a.free(temp);
        const body = try self.encode();
        defer a.free(body);
        try w.write(temp, body);
        try w.move(temp, path, true);
    }
};
/// Persists a tray toggle. The value reaches Gemini on its next launch, because
/// the flag is read once from the environment of the freshly created process.
fn persistLocalFs(enabled: bool) bool {
    if (options_state_dir.len == 0) return false;
    Options.save(options_state_dir, .{ .local_fs = enabled }) catch return false;
    if (journal_sink) |j| {
        const detail = if (enabled) "enabled from tray; takes effect on the next Gemini launch" else "disabled from tray; takes effect on the next Gemini launch";
        j.event("local_file_system", detail) catch {};
    }
    return true;
}
fn control(kind: c.DWORD) callconv(.c) c.BOOL {
    if (kind == c.CTRL_C_EVENT or kind == c.CTRL_BREAK_EVENT or kind == c.CTRL_CLOSE_EVENT) {
        stopping.store(true, .release);
        return 1;
    }
    return 0;
}
const Journal = struct {
    dir: []u8,
    log: []u8,
    /// Resolved from the verified source; stays "unknown" until then so a
    /// failed build detection is never reported as a supported version.
    version: []const u8 = "unknown",
    fn init(home: []const u8) !Journal {
        const dir = try w.join(home, "state");
        try w.mkdir(dir);
        const logs = try w.join(dir, "logs");
        defer a.free(logs);
        try w.mkdir(logs);
        const es = try w.list(logs);
        defer w.freeList(es);
        var count: usize = 0;
        for (es) |e| {
            if (!e.directory and std.mem.startsWith(u8, e.name, "zig-") and std.mem.endsWith(u8, e.name, ".jsonl")) count += 1;
        }
        if (count >= 10) {
            // Remove only old native-launcher logs, never profile/application data.
            var names: std.ArrayList([]const u8) = .empty;
            defer names.deinit(a);
            for (es) |e| {
                if (!e.directory and std.mem.startsWith(u8, e.name, "zig-") and std.mem.endsWith(u8, e.name, ".jsonl")) try names.append(a, e.name);
            }
            std.mem.sort([]const u8, names.items, {}, struct {
                fn less(_: void, x: []const u8, y: []const u8) bool {
                    return std.mem.lessThan(u8, x, y);
                }
            }.less);
            for (names.items[0 .. count - 9]) |n| {
                const path = try w.join(logs, n);
                defer a.free(path);
                const wide = try w.wide(path);
                defer a.free(wide);
                if (c.DeleteFileW(wide) == 0) return error.LogRotationFailed;
            }
        }
        var ft: c.FILETIME = undefined;
        c.GetSystemTimeAsFileTime(&ft);
        const ticks = (@as(u64, ft.dwHighDateTime) << 32) | ft.dwLowDateTime;
        const log = try std.fmt.allocPrint(a, "{s}\\zig-{d}-{d}.jsonl", .{ logs, ticks, c.GetCurrentProcessId() });
        return .{ .dir = dir, .log = log };
    }
    fn deinit(self: Journal) void {
        a.free(self.dir);
        a.free(self.log);
    }
    fn event(self: Journal, event_name: []const u8, detail: []const u8) !void {
        c.AcquireSRWLockExclusive(&journal_lock);
        defer c.ReleaseSRWLockExclusive(&journal_lock);
        var ft: c.FILETIME = undefined;
        c.GetSystemTimeAsFileTime(&ft);
        const ticks = (@as(u64, ft.dwHighDateTime) << 32) | ft.dwLowDateTime;
        const record = try cdp.encode(.{ .schema = 1, .time_filetime = ticks, .engine = "zig", .version = self.version, .event = event_name, .detail = detail });
        defer a.free(record);
        const lw = try w.wide(self.log);
        defer a.free(lw);
        const h = c.CreateFileW(lw, c.FILE_APPEND_DATA, c.FILE_SHARE_READ, null, c.OPEN_ALWAYS, c.FILE_ATTRIBUTE_NORMAL, null);
        if (h == c.INVALID_HANDLE_VALUE) return error.LogOpenFailed;
        defer _ = c.CloseHandle(h);
        try w.writeHandle(h, record);
        try w.writeHandle(h, "\n");
        const temp = try w.join(self.dir, "status-zig.tmp");
        defer a.free(temp);
        const target = try w.join(self.dir, "status-zig.json");
        defer a.free(target);
        try w.write(temp, record);
        try w.move(temp, target, true);
        const line = try std.fmt.allocPrint(a, "[Gemini Zig] {s}: {s}\n", .{ event_name, detail });
        defer a.free(line);
        w.output(line);
    }
};
const Session = struct {
    id: []u8,
    socket: cdp.Socket,
    registration: []u8,
    state: ?[]u8 = null,
    keep_awake: bool = false,
    fn install(http: cdp.Http, id: []const u8, url: []const u8) !Session {
        var socket = try http.websocket(url);
        errdefer socket.close();
        const enabled = try socket.call("Page.enable", .{ .enableFileChooserOpenedEvent = false });
        enabled.deinit();
        const registration = try socket.call("Page.addScriptToEvaluateOnNewDocument", .{ .source = script });
        defer registration.deinit();
        const rid = cdp.text(cdp.field(cdp.field(registration.value, "result") orelse return error.InvalidCdpResult, "identifier") orelse return error.InvalidCdpResult) orelse return error.InvalidCdpResult;
        const copied = try a.dupe(u8, rid);
        errdefer a.free(copied);
        const expression = dispose_script ++ "\n" ++ script;
        const evaluated = try socket.eval(expression);
        evaluated.deinit();
        return .{ .id = try a.dupe(u8, id), .socket = socket, .registration = copied };
    }
    fn dispose(self: *Session) void {
        if (self.keep_awake) {
            if (self.socket.call("Emulation.setFocusEmulationEnabled", .{ .enabled = false })) |r| r.deinit() else |_| {}
            self.keep_awake = false;
        }
        if (self.socket.eval(dispose_script)) |r| r.deinit() else |_| {}
        if (self.socket.call("Page.removeScriptToEvaluateOnNewDocument", .{ .identifier = self.registration })) |r| r.deinit() else |_| {}
        self.socket.close();
        a.free(self.id);
        a.free(self.registration);
        if (self.state) |s| a.free(s);
    }
    fn poll(self: *Session, journal: Journal, tray: ?*gui.TrayContext) !void {
        const expression = "(()=>{try{window.__geminiAutoAllowV1?.tick?.();}catch(_){}return {mode:window.__geminiAutoAllowV1?.mode||'missing',panel:!!document.getElementById('gemini-auto-allow-control-v1'),model:!!document.querySelector('[data-test-id=\"bard-mode-menu-button\"]'),hidden:!!document.hidden};})()";
        const parsed = try self.socket.eval(expression);
        defer parsed.deinit();
        const result = cdp.field(parsed.value, "result") orelse return error.InvalidCdpResult;
        const remote = cdp.field(result, "result") orelse return error.InvalidCdpResult;
        const value = cdp.field(remote, "value") orelse return error.InvalidCdpResult;
        const mode = cdp.text(cdp.field(value, "mode") orelse .null) orelse "missing";
        const safe_mode = if (std.mem.eql(u8, mode, "auto")) "auto" else if (std.mem.eql(u8, mode, "manual")) "manual" else "missing";
        const panel = cdp.field(value, "panel") orelse .null;
        const model = cdp.field(value, "model") orelse .null;
        const hidden_val = cdp.field(value, "hidden") orelse .null;
        const is_hidden = hidden_val == .bool and hidden_val.bool;
        const want_awake = std.mem.eql(u8, safe_mode, "auto");
        if (want_awake and (!self.keep_awake or is_hidden)) {
            if (self.socket.call("Emulation.setFocusEmulationEnabled", .{ .enabled = true })) |r| r.deinit() else |_| {}
            if (self.socket.call("Page.setWebLifecycleState", .{ .state = "active" })) |r| r.deinit() else |_| {}
            if (!self.keep_awake) {
                self.keep_awake = true;
                try journal.event("background_keep_awake", "enabled while auto mode is active");
            }
        } else if (!want_awake and self.keep_awake) {
            if (self.socket.call("Emulation.setFocusEmulationEnabled", .{ .enabled = false })) |r| r.deinit() else |_| {}
            self.keep_awake = false;
            try journal.event("background_keep_awake", "disabled");
        }
        const state = try std.fmt.allocPrint(a, "mode={s} panel={s} model={s}", .{ safe_mode, if (panel == .bool and panel.bool) "ready" else "waiting", if (model == .bool and model.bool) "found" else "missing" });
        if (self.state == null or !std.mem.eql(u8, self.state.?, state)) {
            try journal.event("page_state", state);
            if (tray) |t| {
                const tip = std.fmt.allocPrint(a, "Gemini Workbench V2 · {s}", .{safe_mode}) catch null;
                if (tip) |txt| {
                    defer a.free(txt);
                    t.updateTip(txt);
                }
            }
            if (self.state) |prev| a.free(prev);
            self.state = state;
        } else a.free(state);
    }
};
/// Chromium user-data directory for one build. Two client versions must never
/// share a profile: a newer Chromium would migrate the store and the older build
/// could then refuse or silently reset the session. The original-install mode
/// keeps its own directory, which is only reachable for 1.24.1.
fn profileDir(home: []const u8, version_text: []const u8, original: bool) ![]u8 {
    if (original) return w.join(home, "original-debug-profile");
    return std.fmt.allocPrint(a, "{s}\\profile-{s}", .{ home, version_text });
}
/// Creates the profile directory only when it is missing, so an existing login
/// store is never recreated, migrated or cleared. Returns true when created.
fn ensureProfileDir(path: []const u8) !bool {
    if (try w.attrs(path) != null) return false;
    try w.mkdir(path);
    return true;
}
fn run(home: []const u8, source: []const u8, check: bool, prepare_only: bool, patch_test: bool, seconds: u64, journal: Journal, original: bool, default_profile: bool, tray: ?*gui.TrayContext, local_fs: bool) !void {
    const build = try adapter.buildOf(source);
    // Original-install patch/restore keeps its pinned 1.24.1 backup and marker.
    if (original and !build.legacy_original) return error.OriginalOperationSupportedFor1241Only;
    try adapter.identifyMode(source, if (original) true else try adapter.isPatched(source));
    try journal.event("source_verified", if (original) "x64; patched original mode" else "x64; verified source, isolated copy mode");
    const destpath = try adapter.destPath(home, build.version);
    defer a.free(destpath);
    if (check) {
        if (!original and try w.attrs(destpath) != null) try adapter.validate(source, destpath, "");
        try journal.event("check_complete", "supported build; existing copy verified if present");
        return;
    }
    if (patch_test) {
        try adapter.testPatch(source, home);
        try journal.event("patch_test_passed", "temporary full copy matched pinned output hashes; removed");
        return;
    }
    const destination = if (original) try a.dupe(u8, source) else try adapter.prepare(source, home);
    defer a.free(destination);
    try journal.event("application_verified", if (original) "patched original; signature may be invalidated" else "isolated copy ready; signature may be invalidated by patched resource");
    if (prepare_only) return;
    // Share the legacy loader's loopback guard, so Python and Zig cannot compete.
    var wsadata: c.WSADATA = undefined;
    if (c.WSAStartup(0x202, &wsadata) != 0) return error.WinsockInitFailed;
    defer _ = c.WSACleanup();
    const guard = c.socket(c.AF_INET, c.SOCK_STREAM, c.IPPROTO_TCP);
    if (guard == c.INVALID_SOCKET) return error.InstanceGuardFailed;
    defer _ = c.closesocket(guard);
    var exclusive: c.INT = 1;
    if (c.setsockopt(guard, c.SOL_SOCKET, c.SO_EXCLUSIVEADDRUSE, @ptrCast(&exclusive), @sizeOf(c.INT)) != 0) return error.InstanceGuardFailed;
    var address = std.mem.zeroes(c.sockaddr_in);
    address.sin_family = c.AF_INET;
    address.sin_port = c.htons(19222);
    address.sin_addr.S_un.S_addr = 0x0100007f;
    if (c.bind(guard, @ptrCast(&address), @sizeOf(c.sockaddr_in)) != 0) return error.LoaderAlreadyRunning;
    const profile_storage = if (default_profile) null else try profileDir(home, build.version, original);
    defer if (profile_storage) |p| a.free(p);
    const profile: ?[]const u8 = profile_storage;
    if (profile) |p| _ = try ensureProfileDir(p);
    const exe = try w.join(destination, "Gemini.exe");
    defer a.free(exe);
    var owner = try w.listener(exe, profile);
    if (owner == null) {
        // Do not forward the CDP arguments into an existing single-instance app.
        try w.ensureStopped(exe);
        // Gemini reads the flag from its own environment at startup, so it must
        // be set before the child exists; a running instance keeps the value it
        // was started with. "false" is written explicitly so the option also
        // wins over a user-wide variable of the same name.
        try w.setEnvVar(local_fs_env, if (local_fs) "true" else "false");
        try journal.event("local_file_system", if (local_fs) "GEMINI_ENABLE_LOCAL_FILE_SYSTEM=true; connected folders unlocked for this launch" else "GEMINI_ENABLE_LOCAL_FILE_SYSTEM=false; connected folders stay hidden");
        try w.start(exe, profile);
        for (0..20) |_| {
            if (stopping.load(.acquire)) return;
            c.Sleep(1000);
            owner = try w.listener(exe, profile);
            if (owner != null) break;
        }
        if (owner == null) return error.CdpStartTimeout;
    }
    try journal.event("cdp_ready", if (default_profile) "127.0.0.1:9222; original executable; no user-data-dir override; real account session exposed locally" else "127.0.0.1:9222; executable, per-build profile and startup arguments verified");
    const http = try cdp.Http.init();
    defer http.deinit();
    var sessions: std.ArrayList(Session) = .empty;
    defer {
        for (sessions.items) |*session| session.dispose();
        sessions.deinit(a);
        journal.event("helper_stopped", "manual controls removed; Gemini stays open") catch {};
    }
    const start = c.GetTickCount64();
    var ever_loaded = false;
    w.output("Keep this window open. Ctrl+C unloads the helper. Default mode is manual.\n");
    while (!stopping.load(.acquire) and (seconds == 0 or c.GetTickCount64() - start < seconds * 1000)) {
        const current = try w.listener(exe, profile);
        if (current == null or current.? != owner.?) return error.CdpOwnerChanged;
        const raw = try http.get();
        defer a.free(raw);
        const parsed = try std.json.parseFromSlice(cdp.Json, a, raw, .{});
        defer parsed.deinit();
        if (parsed.value != .array) return error.InvalidTargetList;
        for (parsed.value.array.items) |target| {
            const kind = cdp.text(cdp.field(target, "type") orelse .null) orelse continue;
            if (!std.mem.eql(u8, kind, "page")) continue;
            const url = cdp.text(cdp.field(target, "url") orelse .null) orelse continue;
            if (!cdp.allowed(url)) continue;
            const id = cdp.text(cdp.field(target, "id") orelse .null) orelse continue;
            var found = false;
            for (sessions.items) |s| {
                if (std.mem.eql(u8, s.id, id)) {
                    found = true;
                    break;
                }
            }
            if (!found) {
                if (sessions.items.len >= 16) return error.TooManyPages;
                const endpoint = cdp.text(cdp.field(target, "webSocketDebuggerUrl") orelse .null) orelse continue;
                var session = Session.install(http, id, endpoint) catch |err| {
                    try journal.event("attach_failed", @errorName(err));
                    continue;
                };
                sessions.append(a, session) catch |err| {
                    session.dispose();
                    return err;
                };
                try journal.event("helper_loaded", "manual mode; automatic approval requires explicit user selection");
                ever_loaded = true;
            }
        }
        var index: usize = 0;
        while (index < sessions.items.len) {
            sessions.items[index].poll(journal, tray) catch |err| {
                try journal.event("session_lost", @errorName(err));
                sessions.items[index].dispose();
                _ = sessions.swapRemove(index);
                continue;
            };
            index += 1;
        }
        if (sessions.items.len == 0) {
            try journal.event("waiting_for_page", "open Gemini page in isolated copy");
            if (tray) |t| t.updateTip("Gemini Workbench V2 · 等待 Gemini 页面");
        }
        for (0..10) |_| {
            if (stopping.load(.acquire)) break;
            c.Sleep(100);
        }
    }
    if (seconds != 0 and !ever_loaded) return error.NoGeminiPageAttached;
}
pub fn main() void {
    has_console = gui.attachParentConsole();
    if (has_console) _ = c.SetConsoleOutputCP(65001);
    mainFallible() catch |err| {
        const line = std.fmt.allocPrint(a, "[Gemini Zig] FAILED: {s}\nSee state/status-zig.json and original-transaction.json. Use --restore-original for an interrupted original patch.\n", .{@errorName(err)}) catch return;
        defer a.free(line);
        w.output(line);
        if (!has_console) gui.showMessage("Gemini Workbench V2", line, true);
        c.ExitProcess(1);
    };
}
fn mainFallible() !void {
    const home = try w.exeDir();
    defer a.free(home);
    const root = home[0 .. std.mem.lastIndexOfScalar(u8, home, '\\') orelse return error.InvalidLayout];
    var argc: c.INT = 0;
    const argv = c.CommandLineToArgvW(c.GetCommandLineW(), &argc);
    if (argv == null) return error.ArgumentsFailed;
    defer _ = c.LocalFree(@ptrCast(argv));
    var check = false;
    var prepare_only = false;
    var patch_test = false;
    var original = false;
    var default_profile = false;
    var patch_original = false;
    var restore_original = false;
    var original_test = false;
    var seconds: u64 = 0;
    var explicit: ?[]u8 = null;
    defer if (explicit) |s| a.free(s);
    var local_fs_flag: ?bool = null;
    var i: usize = 1;
    while (i < argc) : (i += 1) {
        const arg = try w.utf8(std.mem.span(argv[i]));
        defer a.free(arg);
        if (std.mem.eql(u8, arg, "--default-profile")) default_profile = true else if (std.mem.eql(u8, arg, "--original")) original = true else if (std.mem.eql(u8, arg, "--patch-original")) patch_original = true else if (std.mem.eql(u8, arg, "--restore-original")) restore_original = true else if (std.mem.eql(u8, arg, "--original-test")) original_test = true else if (std.mem.eql(u8, arg, "--check")) check = true else if (std.mem.eql(u8, arg, "--prepare")) prepare_only = true else if (std.mem.eql(u8, arg, "--patch-test")) patch_test = true else if (std.mem.eql(u8, arg, "--verify-seconds")) {
            i += 1;
            if (i >= argc) return error.InvalidArguments;
            const s = try w.utf8(std.mem.span(argv[i]));
            defer a.free(s);
            seconds = try std.fmt.parseInt(u64, s, 10);
            if (seconds > 86400) return error.InvalidArguments;
        } else if (std.mem.eql(u8, arg, "--source")) {
            i += 1;
            if (i >= argc or explicit != null) return error.InvalidArguments;
            explicit = try w.utf8(std.mem.span(argv[i]));
        } else if (std.mem.eql(u8, arg, "--local-fs")) {
            local_fs_flag = true;
        } else if (std.mem.eql(u8, arg, "--no-local-fs")) {
            local_fs_flag = false;
        } else if (std.mem.eql(u8, arg, "--help")) {
            const help_text = "Gemini Enhanced native Zig launcher (Win32 GUI Tray)\nNo terminal window needed; right-click the system tray icon to exit and unload.\nOptions: --check --prepare --source app-1.24.1|app-1.26.0|app-1.27.4|app-1.29.3 --verify-seconds N --patch-test\nLocal folders (Gemini 1.27.4+): --local-fs / --no-local-fs persist the GEMINI_ENABLE_LOCAL_FILE_SYSTEM option; the tray menu toggles it too and it applies on the next Gemini launch.\nOriginal (1.24.1 only): --patch-original, --original (separate profile), --original --default-profile, --restore-original, --original-test\n";
            w.output(help_text);
            if (!has_console) gui.showMessage("Gemini Workbench V2", help_text, false);
            return;
        } else return error.InvalidArguments;
    }
    if (@as(u32, @intFromBool(check)) + @as(u32, @intFromBool(prepare_only)) + @as(u32, @intFromBool(patch_test)) > 1) return error.InvalidArguments;
    const operations = @as(u32, @intFromBool(patch_original)) + @as(u32, @intFromBool(restore_original)) + @as(u32, @intFromBool(original_test));
    if (operations > 1 or (operations != 0 and (original or check or prepare_only or patch_test or seconds != 0)) or (original and patch_test)) return error.InvalidArguments;
    if (default_profile and (!original or operations != 0 or prepare_only or patch_test)) return error.InvalidArguments;
    if (default_profile) w.output("WARNING: using the original default profile and existing login. Local CDP has powerful access to your real account session. Ctrl+C unloads the helper but does NOT close CDP; exit Gemini to close port 9222.\n");
    const mutex = c.CreateMutexW(null, 1, std.unicode.utf8ToUtf16LeStringLiteral("Local\\GeminiEnhancedZigLauncherV1"));
    if (mutex == null) return error.InstanceGuardFailed;
    defer _ = c.CloseHandle(mutex);
    if (c.GetLastError() == c.ERROR_ALREADY_EXISTS) return error.LauncherAlreadyRunning;
    var journal = try Journal.init(home);
    defer journal.deinit();
    options_state_dir = journal.dir;
    journal_sink = &journal;
    var options = Options.load(journal.dir);
    if (local_fs_flag) |want| {
        if (options.local_fs != want) {
            options.local_fs = want;
            try Options.save(journal.dir, options);
            try journal.event("local_file_system", if (want) "enabled by --local-fs; takes effect on the next Gemini launch" else "disabled by --no-local-fs; takes effect on the next Gemini launch");
        }
    }
    const source = try adapter.sourceDir(root, explicit);
    defer a.free(source);
    // Report the verified build; an unsupported/unknown source keeps "unknown".
    journal.version = if (adapter.buildOf(source) catch null) |build| build.version else "unknown";
    const ctrl_installed = c.SetConsoleCtrlHandler(control, 1) != 0;
    defer if (ctrl_installed) {
        _ = c.SetConsoleCtrlHandler(control, 0);
    };
    if (patch_original or restore_original) {
        adapter.originalPatch(source, home, restore_original) catch |err| {
            journal.event("original_operation_failed", @errorName(err)) catch {};
            return err;
        };
        try journal.event(if (restore_original) "original_restored" else "original_patched", "backup verified; both output files match pinned hashes; no account data changed");
        return;
    }
    if (original_test) {
        try adapter.identify(source);
        try adapter.testOriginal(source, home);
        try journal.event("original_test_passed", "temporary patch, idempotency, restore and mixed-state crash recovery passed");
        return;
    }
    if (check or prepare_only or patch_test) {
        run(home, source, check, prepare_only, patch_test, seconds, journal, original, default_profile, null, options.local_fs) catch |err| {
            journal.event("failed", @errorName(err)) catch {};
            return err;
        };
        return;
    }
    const logs_dir = try w.join(journal.dir, "logs");
    defer a.free(logs_dir);
    const icon_exe = try w.join(source, "Gemini.exe");
    defer a.free(icon_exe);
    const tray = try gui.TrayContext.init(&stopping, logs_dir, icon_exe);
    defer tray.deinit();
    tray.setLocalFs(options.local_fs);
    tray.local_fs_sink = persistLocalFs;

    const WorkerCtx = struct {
        home: []const u8,
        source: []const u8,
        seconds: u64,
        journal: Journal,
        original: bool,
        default_profile: bool,
        local_fs: bool,
        tray: *gui.TrayContext,
        err: ?anyerror = null,

        fn entry(ctx: *@This()) void {
            defer ctx.tray.notifyWorkerDone();
            run(ctx.home, ctx.source, false, false, false, ctx.seconds, ctx.journal, ctx.original, ctx.default_profile, ctx.tray, ctx.local_fs) catch |err| {
                ctx.journal.event("failed", @errorName(err)) catch {};
                ctx.err = err;
            };
        }
    };
    var wctx = WorkerCtx{
        .home = home,
        .source = source,
        .seconds = seconds,
        .journal = journal,
        .original = original,
        .default_profile = default_profile,
        .local_fs = options.local_fs,
        .tray = tray,
    };
    const thread = try std.Thread.spawn(.{}, WorkerCtx.entry, .{&wctx});
    tray.runMessageLoop();
    stopping.store(true, .release);
    thread.join();
    if (wctx.err) |err| return err;
}
test "each build gets its own profile directory" {
    const legacy = try profileDir(".", "1.24.1", false);
    defer a.free(legacy);
    const next = try profileDir(".", "1.26.0", false);
    defer a.free(next);
    try std.testing.expectEqualStrings(".\\profile-1.24.1", legacy);
    try std.testing.expectEqualStrings(".\\profile-1.26.0", next);
    // Sharing one store across client versions lets the newer Chromium migrate
    // it, so the two paths must never collapse to the same directory.
    try std.testing.expect(!std.mem.eql(u8, legacy, next));
    // Original-install mode keeps the existing directory and is 1.24.1-only.
    const original = try profileDir(".", "1.24.1", true);
    defer a.free(original);
    try std.testing.expectEqualStrings(".\\original-debug-profile", original);
    try std.testing.expect(!std.mem.eql(u8, original, legacy));
}

test "profile directory is created once and reused without data loss" {
    var cwd_buf: [4096]u16 = undefined;
    const cwd_len = c.GetCurrentDirectoryW(cwd_buf.len, &cwd_buf);
    if (cwd_len == 0 or cwd_len >= cwd_buf.len) return error.CurrentDirectoryFailed;
    const cwd = try w.utf8(cwd_buf[0..cwd_len]);
    defer a.free(cwd);
    const home = try std.fmt.allocPrint(a, "{s}\\.zig-test-profile-{d}", .{ cwd, c.GetCurrentProcessId() });
    defer a.free(home);
    defer if ((w.attrs(home) catch null) != null) {
        w.removeTree(home) catch {};
    };
    try w.mkdir(home);
    const path = try profileDir(home, "1.26.0", false);
    defer a.free(path);
    try std.testing.expect(try ensureProfileDir(path));
    // Simulate existing login state inside the store.
    const marker = try w.join(path, "Local State");
    defer a.free(marker);
    try w.write(marker, "signed-in");
    // A second launch must reuse the directory and leave its content untouched.
    try std.testing.expect(!try ensureProfileDir(path));
    const data = try w.read(marker, 64);
    defer a.free(data);
    try std.testing.expectEqualStrings("signed-in", data);
    // The other build gets its own empty directory; the first one keeps its data.
    const other = try profileDir(home, "1.24.1", false);
    defer a.free(other);
    try std.testing.expect(try ensureProfileDir(other));
    try std.testing.expect((w.attrs(marker) catch null) != null);
    try std.testing.expect(!try ensureProfileDir(other));
}
test "local folder option round-trips and never turns itself on" {
    const off = try (Options{}).encode();
    defer a.free(off);
    try std.testing.expect(std.mem.indexOf(u8, off, "\"local_file_system\":false") != null);
    try std.testing.expect(!Options.parse(off).local_fs);
    const on = try (Options{ .local_fs = true }).encode();
    defer a.free(on);
    try std.testing.expect(Options.parse(on).local_fs);
    // A missing, empty, truncated or foreign file must fall back to "off":
    // enabling connected folders is always an explicit user decision.
    try std.testing.expect(!Options.parse("").local_fs);
    try std.testing.expect(!Options.parse("{\"schema\":1}").local_fs);
    try std.testing.expect(!Options.parse("{\"local_file_system\":").local_fs);
    try std.testing.expect(!Options.parse("{\"local_file_system\":\"yes\"}").local_fs);
    // Keys written by a newer launcher are ignored instead of failing the load.
    try std.testing.expect(Options.parse("{\"schema\":1,\"local_file_system\":true,\"future\":1}").local_fs);
}
test "local folder option is stored in state/options.json" {
    var cwd_buf: [4096]u16 = undefined;
    const cwd_len = c.GetCurrentDirectoryW(cwd_buf.len, &cwd_buf);
    if (cwd_len == 0 or cwd_len >= cwd_buf.len) return error.CurrentDirectoryFailed;
    const cwd = try w.utf8(cwd_buf[0..cwd_len]);
    defer a.free(cwd);
    const home = try std.fmt.allocPrint(a, "{s}\\.zig-test-options-{d}", .{ cwd, c.GetCurrentProcessId() });
    defer a.free(home);
    defer if ((w.attrs(home) catch null) != null) {
        w.removeTree(home) catch {};
    };
    try w.mkdir(home);
    // No file yet: the feature stays off.
    try std.testing.expect(!Options.load(home).local_fs);
    try Options.save(home, .{ .local_fs = true });
    try std.testing.expect(Options.load(home).local_fs);
    // The tray toggle must be able to switch it back off.
    try Options.save(home, .{ .local_fs = false });
    try std.testing.expect(!Options.load(home).local_fs);
    // Only the option file is written; no temporary file is left behind.
    const temp = try w.join(home, "options.json.tmp");
    defer a.free(temp);
    try std.testing.expect((w.attrs(temp) catch null) == null);
}
test "local folder option is handed to Gemini through its environment" {
    try w.setEnvVar(local_fs_env, "true");
    var buf: [16]u16 = undefined;
    const name_w = try w.wide(local_fs_env);
    defer a.free(name_w);
    const n = c.GetEnvironmentVariableW(name_w, &buf, @intCast(buf.len));
    try std.testing.expect(n == 4);
    const value = try w.utf8(buf[0..n]);
    defer a.free(value);
    try std.testing.expectEqualStrings("true", value);
    // Switching the option off must override the value instead of deleting it,
    // so a user-wide variable of the same name cannot silently win.
    try w.setEnvVar(local_fs_env, "false");
    const m = c.GetEnvironmentVariableW(name_w, &buf, @intCast(buf.len));
    try std.testing.expect(m == 5);
    const off = try w.utf8(buf[0..m]);
    defer a.free(off);
    try std.testing.expectEqualStrings("false", off);
    try w.setEnvVar(local_fs_env, null);
    try std.testing.expect(c.GetEnvironmentVariableW(name_w, &buf, @intCast(buf.len)) == 0);
}
test {
    _ = @import("zig_win.zig");
    _ = @import("zig_adapter.zig");
    _ = @import("zig_cdp.zig");
    _ = @import("zig_gui.zig");
}
