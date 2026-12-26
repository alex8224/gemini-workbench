const std = @import("std");
pub const c = @import("zig_windows_api.zig");
pub const a = std.heap.c_allocator;
pub fn wide(s: []const u8) ![:0]u16 {
    return std.unicode.utf8ToUtf16LeAllocZ(a, s);
}

test "default profile startup never overrides user directory" {
    const cmd = try startCommand("C:\\Gemini\\Gemini.exe", null);
    defer a.free(cmd);
    try std.testing.expect(std.mem.indexOf(u8, cmd, "user-data-dir") == null);
    try std.testing.expect(std.mem.indexOf(u8, cmd, "--remote-debugging-address=127.0.0.1") != null);
    const isolated = try startCommand("C:\\Gemini\\Gemini.exe", "C:\\Test Profile");
    defer a.free(isolated);
    try std.testing.expect(std.mem.indexOf(u8, isolated, "--user-data-dir=\"C:\\Test Profile\"") != null);
}

test "start command pins the loopback pair and one profile only" {
    const isolated = try startCommand("C:\\home\\app-1.26.0\\Gemini.exe", "C:\\home\\profile-1.26.0");
    defer a.free(isolated);
    try std.testing.expectEqualStrings("\"C:\\home\\app-1.26.0\\Gemini.exe\" --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 --user-data-dir=\"C:\\home\\profile-1.26.0\"", isolated);
    const plain = try startCommand("C:\\home\\app-1.24.1\\Gemini.exe", null);
    defer a.free(plain);
    try std.testing.expectEqualStrings("\"C:\\home\\app-1.24.1\\Gemini.exe\" --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222", plain);
    // No sandbox, web-security or extra debugging switches may ever be added.
    for ([_][]const u8{ isolated, plain }) |command| {
        try std.testing.expect(std.mem.indexOf(u8, command, "--no-sandbox") == null);
        try std.testing.expect(std.mem.indexOf(u8, command, "disable-web-security") == null);
        try std.testing.expect(std.mem.indexOf(u8, command, "remote-allow-origins") == null);
    }
    // The generated arguments must satisfy the listener policy they are checked against.
    try std.testing.expect(argumentsMatch(&[_][]const u8{
        "--remote-debugging-address=127.0.0.1",
        "--remote-debugging-port=9222",
        "--user-data-dir=C:\\home\\profile-1.26.0",
    }, "C:\\home\\profile-1.26.0"));
}

test "running instance must match the selected profile" {
    const next = [_][]const u8{
        "--remote-debugging-address=127.0.0.1",
        "--remote-debugging-port=9222",
        "--user-data-dir=C:\\home\\profile-1.26.0",
    };
    try std.testing.expect(argumentsMatch(&next, "C:\\home\\profile-1.26.0"));
    // Path comparison stays case-insensitive, like every other path check.
    try std.testing.expect(argumentsMatch(&next, "c:\\HOME\\PROFILE-1.26.0"));
    // A listener from the other build is a foreign owner, never a reusable one.
    try std.testing.expect(!argumentsMatch(&next, "C:\\home\\profile-1.24.1"));
    // A profile-less listener is only acceptable when no profile was requested.
    const bare = [_][]const u8{
        "--remote-debugging-address=127.0.0.1",
        "--remote-debugging-port=9222",
    };
    try std.testing.expect(argumentsMatch(&bare, null));
    try std.testing.expect(!argumentsMatch(&bare, "C:\\home\\profile-1.26.0"));
    try std.testing.expect(!argumentsMatch(&next, null));
    // Any other data path or debugging endpoint fails closed.
    const data_path = [_][]const u8{
        "--remote-debugging-address=127.0.0.1",
        "--remote-debugging-port=9222",
        "--user-data-dir=C:\\home\\profile-1.26.0",
        "--data-path=C:\\other",
    };
    try std.testing.expect(!argumentsMatch(&data_path, "C:\\home\\profile-1.26.0"));
    const bare_flag = [_][]const u8{
        "--remote-debugging-address=127.0.0.1",
        "--remote-debugging-port=9222",
        "--user-data-dir",
        "C:\\home\\profile-1.26.0",
    };
    try std.testing.expect(!argumentsMatch(&bare_flag, "C:\\home\\profile-1.26.0"));
    const wildcard_address = [_][]const u8{
        "--remote-debugging-address=0.0.0.0",
        "--remote-debugging-port=9222",
        "--user-data-dir=C:\\home\\profile-1.26.0",
    };
    try std.testing.expect(!argumentsMatch(&wildcard_address, "C:\\home\\profile-1.26.0"));
    const other_port = [_][]const u8{
        "--remote-debugging-address=127.0.0.1",
        "--remote-debugging-port=9333",
        "--user-data-dir=C:\\home\\profile-1.26.0",
    };
    try std.testing.expect(!argumentsMatch(&other_port, "C:\\home\\profile-1.26.0"));
    // The pair must both be present; one alone is not enough.
    const address_only = [_][]const u8{
        "--remote-debugging-address=127.0.0.1",
        "--user-data-dir=C:\\home\\profile-1.26.0",
    };
    try std.testing.expect(!argumentsMatch(&address_only, "C:\\home\\profile-1.26.0"));
}
/// Argument policy for an instance that already owns the CDP port. `args` are
/// the process arguments without the program path. Only the loopback debugging
/// pair plus exactly the selected profile is accepted; any other data path or
/// debugging/network override fails closed.
pub fn argumentsMatch(args: []const []const u8, profile: ?[]const u8) bool {
    var expected_buf: [1024]u8 = undefined;
    const expected = if (profile) |p|
        std.fmt.bufPrint(&expected_buf, "--user-data-dir={s}", .{p}) catch return false
    else
        "";
    var profile_ok = profile == null;
    var address_ok = false;
    var port_ok = false;
    for (args) |s| {
        if (std.mem.startsWith(u8, s, "--user-data-dir=")) {
            if (profile == null or !same(s, expected)) return false;
            profile_ok = true;
        }
        if (std.mem.eql(u8, s, "--user-data-dir") or std.mem.startsWith(u8, s, "--data-path")) return false;
        if (std.mem.startsWith(u8, s, "--remote-debugging-address=")) {
            if (!std.mem.eql(u8, s, "--remote-debugging-address=127.0.0.1")) return false;
            address_ok = true;
        }
        if (std.mem.startsWith(u8, s, "--remote-debugging-port=")) {
            if (!std.mem.eql(u8, s, "--remote-debugging-port=9222")) return false;
            port_ok = true;
        }
    }
    return profile_ok and address_ok and port_ok;
}
pub fn utf8(s: []const u16) ![]u8 {
    return std.unicode.utf16LeToUtf8Alloc(a, s);
}
pub fn join(left: []const u8, right: []const u8) ![]u8 {
    return std.fmt.allocPrint(a, "{s}\\{s}", .{ left, right });
}
pub fn same(x: []const u8, y: []const u8) bool {
    return std.ascii.eqlIgnoreCase(x, y);
}
pub fn attrs(path: []const u8) !?u32 {
    const w = try wide(path);
    defer a.free(w);
    const v = c.GetFileAttributesW(w);
    if (v == c.INVALID_FILE_ATTRIBUTES) {
        const e = c.GetLastError();
        if (e == c.ERROR_FILE_NOT_FOUND or e == c.ERROR_PATH_NOT_FOUND) return null;
        return error.FileAttributesFailed;
    }
    if (v & c.FILE_ATTRIBUTE_REPARSE_POINT != 0) return error.LinkedPathRejected;
    return v;
}
pub fn mkdir(path: []const u8) !void {
    if (try attrs(path)) |v| {
        if (v & c.FILE_ATTRIBUTE_DIRECTORY == 0) return error.NotDirectory;
        return;
    }
    const w = try wide(path);
    defer a.free(w);
    if (c.CreateDirectoryW(w, null) == 0) return error.CreateDirectoryFailed;
}
pub fn open(path: []const u8, writing: bool) !c.HANDLE {
    _ = try attrs(path);
    const w = try wide(path);
    defer a.free(w);
    const h = c.CreateFileW(w, if (writing) c.GENERIC_WRITE else c.GENERIC_READ, c.FILE_SHARE_READ, null, if (writing) c.CREATE_ALWAYS else c.OPEN_EXISTING, c.FILE_ATTRIBUTE_NORMAL, null);
    if (h == c.INVALID_HANDLE_VALUE) return error.OpenFileFailed;
    return h;
}
pub fn writeHandle(h: c.HANDLE, data: []const u8) !void {
    var offset: usize = 0;
    while (offset < data.len) {
        var n: c.DWORD = 0;
        const size: c.DWORD = @intCast(@min(data.len - offset, 1024 * 1024));
        if (c.WriteFile(h, data.ptr + offset, size, &n, null) == 0 or n == 0) return error.WriteFailed;
        offset += n;
    }
}
pub fn read(path: []const u8, max: usize) ![]u8 {
    const h = try open(path, false);
    defer _ = c.CloseHandle(h);
    var size: c.LARGE_INTEGER = undefined;
    if (c.GetFileSizeEx(h, &size) == 0 or size.QuadPart < 0 or size.QuadPart > max) return error.FileTooLarge;
    const buf = try a.alloc(u8, @intCast(size.QuadPart));
    errdefer a.free(buf);
    var offset: usize = 0;
    while (offset < buf.len) {
        var n: c.DWORD = 0;
        if (c.ReadFile(h, buf.ptr + offset, @intCast(@min(buf.len - offset, 1024 * 1024)), &n, null) == 0 or n == 0) return error.ReadFailed;
        offset += n;
    }
    return buf;
}
pub fn write(path: []const u8, data: []const u8) !void {
    const h = try open(path, true);
    defer _ = c.CloseHandle(h);
    try writeHandle(h, data);
}
pub fn move(from: []const u8, to: []const u8, replace: bool) !void {
    const f = try wide(from);
    defer a.free(f);
    const t = try wide(to);
    defer a.free(t);
    if (c.MoveFileExW(f, t, if (replace) c.MOVEFILE_REPLACE_EXISTING | c.MOVEFILE_WRITE_THROUGH else c.MOVEFILE_WRITE_THROUGH) == 0) {
        return switch (c.GetLastError()) {
            c.ERROR_SHARING_VIOLATION => error.RenameSharingViolation,
            c.ERROR_ACCESS_DENIED => error.RenameAccessDenied,
            c.ERROR_FILE_NOT_FOUND => error.RenameSourceMissing,
            else => error.RenameFailed,
        };
    }
}
pub fn sha(data: []const u8) [64]u8 {
    var digest: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(data, &digest, .{});
    return std.fmt.bytesToHex(digest, .lower);
}
pub fn copyFile(from: []const u8, to: []const u8) !void {
    _ = try attrs(from);
    if (try attrs(to) != null) return error.DestinationExists;
    const f = try wide(from);
    defer a.free(f);
    const t = try wide(to);
    defer a.free(t);
    if (c.CopyFileW(f, t, 1) == 0) return error.CopyFailed;
}
pub fn lockForReplace(path: []const u8) !c.HANDLE {
    _ = try attrs(path);
    const p = try wide(path);
    defer a.free(p);
    // Deny readers/writers (including a new application launch) but allow our rename.
    const h = c.CreateFileW(p, c.GENERIC_READ, c.FILE_SHARE_DELETE, null, c.OPEN_EXISTING, c.FILE_ATTRIBUTE_NORMAL, null);
    if (h == c.INVALID_HANDLE_VALUE) return error.CloseOriginalGeminiFirst;
    return h;
}
extern "kernel32" fn K32EnumProcesses([*]c.DWORD, c.DWORD, *c.DWORD) callconv(.c) c.BOOL;
pub fn ensureStopped(exe: []const u8) !void {
    var pids: [8192]c.DWORD = undefined;
    var bytes: c.DWORD = 0;
    if (K32EnumProcesses(&pids, @sizeOf(@TypeOf(pids)), &bytes) == 0 or bytes == @sizeOf(@TypeOf(pids))) return error.ProcessEnumerationFailed;
    for (pids[0 .. bytes / @sizeOf(c.DWORD)]) |pid| {
        if (pid == 0) continue;
        const h = c.OpenProcess(c.PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if (h == null) continue;
        defer _ = c.CloseHandle(h);
        var buf: [32768]u16 = undefined;
        var size: c.DWORD = buf.len;
        if (c.QueryFullProcessImageNameW(h, 0, &buf, &size) == 0) continue;
        const path = try utf8(buf[0..size]);
        defer a.free(path);
        if (same(path, exe)) return error.CloseOriginalGeminiFirst;
    }
}
pub fn fileSha(path: []const u8) ![64]u8 {
    const h = try open(path, false);
    defer _ = c.CloseHandle(h);
    return handleSha(h);
}
pub fn handleSha(h: c.HANDLE) ![64]u8 {
    if (c.SetFilePointer(h, 0, null, c.FILE_BEGIN) == c.INVALID_SET_FILE_POINTER and c.GetLastError() != 0) return error.SeekFailed;
    var hash = std.crypto.hash.sha2.Sha256.init(.{});
    var buf: [65536]u8 = undefined;
    while (true) {
        var n: c.DWORD = 0;
        if (c.ReadFile(h, &buf, buf.len, &n, null) == 0) return error.ReadFailed;
        if (n == 0) break;
        hash.update(buf[0..n]);
    }
    var digest: [32]u8 = undefined;
    hash.final(&digest);
    return std.fmt.bytesToHex(digest, .lower);
}
pub const Entry = struct { name: []u8, directory: bool };
pub fn list(path: []const u8) ![]Entry {
    const mask = try join(path, "*");
    defer a.free(mask);
    const w = try wide(mask);
    defer a.free(w);
    var data: c.WIN32_FIND_DATAW = undefined;
    const h = c.FindFirstFileW(w, &data);
    if (h == c.INVALID_HANDLE_VALUE) return error.ListDirectoryFailed;
    defer _ = c.FindClose(h);
    var entries: std.ArrayList(Entry) = .empty;
    errdefer {
        for (entries.items) |e| a.free(e.name);
        entries.deinit(a);
    }
    while (true) {
        const name16 = std.mem.sliceTo(&data.cFileName, 0);
        if (!std.mem.eql(u16, name16, &[_]u16{'.'}) and !std.mem.eql(u16, name16, &[_]u16{ '.', '.' })) {
            if (data.dwFileAttributes & c.FILE_ATTRIBUTE_REPARSE_POINT != 0) return error.LinkedPathRejected;
            try entries.append(a, .{ .name = try utf8(name16), .directory = data.dwFileAttributes & c.FILE_ATTRIBUTE_DIRECTORY != 0 });
        }
        if (c.FindNextFileW(h, &data) == 0) {
            if (c.GetLastError() != c.ERROR_NO_MORE_FILES) return error.ListDirectoryFailed;
            break;
        }
    }
    return entries.toOwnedSlice(a);
}
pub fn freeList(entries: []Entry) void {
    for (entries) |e| a.free(e.name);
    a.free(entries);
}
pub fn copyTree(from: []const u8, to: []const u8) !void {
    if (try attrs(to) != null) return error.DestinationExists;
    try mkdir(to);
    const es = try list(from);
    defer freeList(es);
    for (es) |e| {
        const f = try join(from, e.name);
        defer a.free(f);
        const t = try join(to, e.name);
        defer a.free(t);
        if (e.directory) try copyTree(f, t) else {
            const fw = try wide(f);
            defer a.free(fw);
            const tw = try wide(t);
            defer a.free(tw);
            if (c.CopyFileW(fw, tw, 1) == 0) return error.CopyFailed;
        }
    }
}
pub fn removeTree(path: []const u8) !void {
    const es = try list(path);
    defer freeList(es);
    for (es) |e| {
        const p = try join(path, e.name);
        defer a.free(p);
        if (e.directory) try removeTree(p) else {
            const w = try wide(p);
            defer a.free(w);
            if (c.DeleteFileW(w) == 0) return error.DeleteFailed;
        }
    }
    const w = try wide(path);
    defer a.free(w);
    if (c.RemoveDirectoryW(w) == 0) return error.DeleteFailed;
}
pub fn output(text: []const u8) void {
    const h = c.GetStdHandle(c.STD_OUTPUT_HANDLE);
    if (h == null or h == c.INVALID_HANDLE_VALUE) return;
    writeHandle(h, text) catch {};
}
pub fn exeDir() ![]u8 {
    var buf: [32768]u16 = undefined;
    const n = c.GetModuleFileNameW(null, &buf, buf.len);
    if (n == 0 or n == buf.len) return error.ExecutablePathFailed;
    const path = try utf8(buf[0..n]);
    defer a.free(path);
    const index = std.mem.lastIndexOfScalar(u8, path, '\\') orelse return error.InvalidPath;
    return a.dupe(u8, path[0..index]);
}
extern "ntdll" fn NtQueryInformationProcess(c.HANDLE, c.ULONG, ?*anyopaque, c.ULONG, ?*c.ULONG) callconv(.c) c.LONG;
const UnicodeString = extern struct { len: u16, max: u16, buffer: ?[*]u16 };
pub fn processMatches(pid: u32, exe: []const u8, profile: ?[]const u8) !bool {
    const h = c.OpenProcess(c.PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (h == null) return error.ProcessQueryFailed;
    defer _ = c.CloseHandle(h);
    var buf: [32768]u16 = undefined;
    var len: c.DWORD = buf.len;
    if (c.QueryFullProcessImageNameW(h, 0, &buf, &len) == 0) return error.ProcessQueryFailed;
    const path = try utf8(buf[0..len]);
    defer a.free(path);
    if (!same(path, exe)) return false;
    var needed: c.ULONG = 0;
    _ = NtQueryInformationProcess(h, 60, null, 0, &needed);
    if (needed < @sizeOf(UnicodeString) or needed > 1024 * 1024) return error.CommandLineQueryFailed;
    const raw = try a.alignedAlloc(u8, .@"8", needed);
    defer a.free(raw);
    if (NtQueryInformationProcess(h, 60, raw.ptr, needed, &needed) < 0) return error.CommandLineQueryFailed;
    const us: *const UnicodeString = @ptrCast(raw.ptr);
    const p = us.buffer orelse return error.CommandLineQueryFailed;
    // NtQueryInformationProcess returns an in-buffer UNICODE_STRING.
    if (@intFromPtr(p) < @intFromPtr(raw.ptr) or @intFromPtr(p) + us.len > @intFromPtr(raw.ptr) + raw.len) return error.CommandLineQueryFailed;
    const cmd = try a.allocSentinel(u16, us.len / 2, 0);
    defer a.free(cmd);
    @memcpy(cmd, p[0 .. us.len / 2]);
    var count: c.INT = 0;
    const argv = c.CommandLineToArgvW(cmd, &count);
    if (argv == null) return error.CommandLineQueryFailed;
    defer _ = c.LocalFree(@ptrCast(argv));
    var args: std.ArrayList([]const u8) = .empty;
    defer {
        for (args.items) |s| a.free(s);
        args.deinit(a);
    }
    for (argv[1..@intCast(count)]) |arg| try args.append(a, try utf8(std.mem.span(arg)));
    return argumentsMatch(args.items, profile);
}
pub fn listener(exe: []const u8, profile: ?[]const u8) !?u32 {
    var owner: ?u32 = null;
    for ([_]c.ULONG{ c.AF_INET, c.AF_INET6 }) |family| {
        var size: c.DWORD = 0;
        const first = c.GetExtendedTcpTable(null, &size, 0, family, c.TCP_TABLE_OWNER_PID_LISTENER, 0);
        if (first != c.ERROR_INSUFFICIENT_BUFFER) return error.TcpTableFailed;
        const raw = try a.alignedAlloc(u8, .@"8", size);
        defer a.free(raw);
        if (c.GetExtendedTcpTable(raw.ptr, &size, 0, family, c.TCP_TABLE_OWNER_PID_LISTENER, 0) != 0) return error.TcpTableFailed;
        if (family == c.AF_INET) {
            const table: *c.MIB_TCPTABLE_OWNER_PID = @ptrCast(raw.ptr);
            const rows: [*]c.MIB_TCPROW_OWNER_PID = @ptrCast(&table.table);
            for (rows[0..table.dwNumEntries]) |r| {
                if (c.ntohs(@intCast(r.dwLocalPort & 65535)) != 9222) continue;
                if (r.dwLocalAddr != 0x0100007f) return error.NonLoopbackCdpRejected;
                if (owner != null and owner.? != r.dwOwningPid) return error.MultipleCdpOwners;
                if (!try processMatches(r.dwOwningPid, exe, profile)) return error.ForeignCdpOwner;
                owner = r.dwOwningPid;
            }
        } else {
            const table: *c.MIB_TCP6TABLE_OWNER_PID = @ptrCast(raw.ptr);
            const rows: [*]c.MIB_TCP6ROW_OWNER_PID = @ptrCast(&table.table);
            for (rows[0..table.dwNumEntries]) |r| {
                if (c.ntohs(@intCast(r.dwLocalPort & 65535)) == 9222) return error.Ipv6CdpRejected;
            }
        }
    }
    return owner;
}
/// Sets (or clears, when value is null) a variable in this process environment.
/// Children created afterwards inherit it, so the launcher can hand an option to
/// Gemini (for example GEMINI_ENABLE_LOCAL_FILE_SYSTEM) without touching any
/// user-wide or machine-wide setting.
pub fn setEnvVar(name: []const u8, value: ?[]const u8) !void {
    const name_w = try wide(name);
    defer a.free(name_w);
    if (value) |v| {
        const value_w = try wide(v);
        defer a.free(value_w);
        if (c.SetEnvironmentVariableW(name_w, value_w) == 0) return error.SetEnvironmentFailed;
    } else {
        if (c.SetEnvironmentVariableW(name_w, null) == 0) return error.SetEnvironmentFailed;
    }
}

pub fn startCommand(exe: []const u8, profile: ?[]const u8) ![]u8 {
    return if (profile) |p|
        std.fmt.allocPrint(a, "\"{s}\" --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 --user-data-dir=\"{s}\"", .{ exe, p })
    else
        std.fmt.allocPrint(a, "\"{s}\" --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222", .{exe});
}
pub fn start(exe: []const u8, profile: ?[]const u8) !void {
    const command = try startCommand(exe, profile);
    defer a.free(command);
    const app = try wide(exe);
    defer a.free(app);
    const cmd = try wide(command);
    defer a.free(cmd);
    var si = std.mem.zeroes(c.STARTUPINFOW);
    si.cb = @sizeOf(c.STARTUPINFOW);
    var pi: c.PROCESS_INFORMATION = undefined;
    if (c.CreateProcessW(app, cmd, null, null, 0, 0, null, null, &si, &pi) == 0) return error.AppStartFailed;
    _ = c.CloseHandle(pi.hThread);
    _ = c.CloseHandle(pi.hProcess);
}

pub fn defaultGeminiInstallDir() !?[]u8 {
    const var_name = try wide("LOCALAPPDATA");
    defer a.free(var_name);
    var buf: [1024]u16 = undefined;
    const n = c.GetEnvironmentVariableW(var_name, &buf, @intCast(buf.len));
    if (n == 0 or n >= buf.len) return null;
    const local_app_data = try utf8(buf[0..n]);
    defer a.free(local_app_data);
    const dir = try join(local_app_data, "Google\\Gemini");
    errdefer a.free(dir);
    const attr = (attrs(dir) catch null) orelse {
        a.free(dir);
        return null;
    };
    if (attr & c.FILE_ATTRIBUTE_DIRECTORY == 0) {
        a.free(dir);
        return null;
    }
    return dir;
}

test "hash and path helpers" {
    try std.testing.expectEqualStrings("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", &sha("abc"));
    try std.testing.expect(same("C:\\Test", "c:\\test"));
}
