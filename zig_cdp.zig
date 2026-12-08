const std = @import("std");
const w = @import("zig_win.zig");
const c = w.c;
const a = w.a;
pub const Json = std.json.Value;
pub fn field(v: Json, key: []const u8) ?Json {
    return if (v == .object) v.object.get(key) else null;
}
pub fn text(v: Json) ?[]const u8 {
    return if (v == .string) v.string else null;
}
pub fn encode(value: anytype) ![]u8 {
    return std.json.Stringify.valueAlloc(a, value, .{});
}
pub const Http = struct {
    session: c.HINTERNET,
    pub fn init() !Http {
        const s = c.WinHttpOpen(std.unicode.utf8ToUtf16LeStringLiteral("Gemini-Zig-Launcher/1"), c.WINHTTP_ACCESS_TYPE_NO_PROXY, null, null, 0);
        if (s == null) return error.HttpInitFailed;
        errdefer _ = c.WinHttpCloseHandle(s);
        if (c.WinHttpSetTimeouts(s, 2000, 2000, 2000, 2000) == 0) return error.HttpTimeoutFailed;
        return .{ .session = s };
    }
    pub fn deinit(self: Http) void {
        _ = c.WinHttpCloseHandle(self.session);
    }
    fn connect(self: Http) !c.HINTERNET {
        const h = c.WinHttpConnect(self.session, std.unicode.utf8ToUtf16LeStringLiteral("127.0.0.1"), 9222, 0);
        if (h == null) return error.HttpConnectFailed;
        return h;
    }
    pub fn get(self: Http) ![]u8 {
        const conn = try self.connect();
        defer _ = c.WinHttpCloseHandle(conn);
        const req = c.WinHttpOpenRequest(conn, std.unicode.utf8ToUtf16LeStringLiteral("GET"), std.unicode.utf8ToUtf16LeStringLiteral("/json/list"), null, null, null, 0);
        if (req == null) return error.HttpRequestFailed;
        defer _ = c.WinHttpCloseHandle(req);
        var policy: c.DWORD = c.WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
        if (c.WinHttpSetOption(req, c.WINHTTP_OPTION_REDIRECT_POLICY, &policy, @sizeOf(c.DWORD)) == 0) return error.HttpOptionFailed;
        if (c.WinHttpSendRequest(req, null, 0, null, 0, 0, 0) == 0 or c.WinHttpReceiveResponse(req, null) == 0) return error.HttpRequestFailed;
        var status: c.DWORD = 0;
        var len: c.DWORD = @sizeOf(c.DWORD);
        if (c.WinHttpQueryHeaders(req, c.WINHTTP_QUERY_STATUS_CODE | c.WINHTTP_QUERY_FLAG_NUMBER, null, &status, &len, null) == 0 or status != 200) return error.HttpStatusFailed;
        var data: std.ArrayList(u8) = .empty;
        errdefer data.deinit(a);
        var buf: [8192]u8 = undefined;
        while (true) {
            var n: c.DWORD = 0;
            if (c.WinHttpReadData(req, &buf, buf.len, &n) == 0) return error.HttpReadFailed;
            if (n == 0) break;
            if (data.items.len + n > 1024 * 1024) return error.HttpResponseTooLarge;
            try data.appendSlice(a, buf[0..n]);
        }
        return data.toOwnedSlice(a);
    }
    pub fn websocket(self: Http, url: []const u8) !Socket {
        const prefix = "ws://127.0.0.1:9222/devtools/page/";
        if (!std.mem.startsWith(u8, url, prefix) or url.len <= prefix.len or std.mem.indexOfAny(u8, url[prefix.len..], "?#/\\\r\n") != null) return error.InvalidDebuggerEndpoint;
        const path = try w.wide(url["ws://127.0.0.1:9222".len..]);
        defer a.free(path);
        const conn = try self.connect();
        errdefer _ = c.WinHttpCloseHandle(conn);
        const req = c.WinHttpOpenRequest(conn, std.unicode.utf8ToUtf16LeStringLiteral("GET"), path, null, null, null, 0);
        if (req == null) return error.WebSocketRequestFailed;
        defer _ = c.WinHttpCloseHandle(req);
        if (c.WinHttpSetTimeouts(req, 2000, 2000, 2000, 2000) == 0) return error.WebSocketTimeoutFailed;
        if (c.WinHttpSetOption(req, c.WINHTTP_OPTION_UPGRADE_TO_WEB_SOCKET, null, 0) == 0) return error.WebSocketUpgradeFailed;
        if (c.WinHttpSendRequest(req, null, 0, null, 0, 0, 0) == 0 or c.WinHttpReceiveResponse(req, null) == 0) return error.WebSocketUpgradeFailed;
        const sock = c.WinHttpWebSocketCompleteUpgrade(req, 0);
        if (sock == null) return error.WebSocketUpgradeFailed;
        return .{ .conn = conn, .handle = sock };
    }
};
pub const Socket = struct {
    conn: c.HINTERNET,
    handle: c.HINTERNET,
    sequence: u32 = 0,
    pub fn close(self: Socket) void {
        _ = c.WinHttpWebSocketClose(self.handle, 1000, null, 0);
        _ = c.WinHttpCloseHandle(self.handle);
        _ = c.WinHttpCloseHandle(self.conn);
    }
    fn receive(self: Socket) ![]u8 {
        var data: std.ArrayList(u8) = .empty;
        errdefer data.deinit(a);
        var buf: [65536]u8 = undefined;
        const deadline = c.GetTickCount64() + 6000;
        while (c.GetTickCount64() < deadline) {
            var n: c.DWORD = 0;
            var kind: c.WINHTTP_WEB_SOCKET_BUFFER_TYPE = undefined;
            if (c.WinHttpWebSocketReceive(self.handle, &buf, buf.len, &n, &kind) != 0) return error.WebSocketReceiveFailed;
            if (kind == c.WINHTTP_WEB_SOCKET_CLOSE_BUFFER_TYPE) return error.WebSocketClosed;
            if (data.items.len + n > 4 * 1024 * 1024) return error.CdpResponseTooLarge;
            try data.appendSlice(a, buf[0..n]);
            if (kind == c.WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE) return data.toOwnedSlice(a);
            if (kind != c.WINHTTP_WEB_SOCKET_UTF8_FRAGMENT_BUFFER_TYPE) return error.UnexpectedWebSocketFrame;
        }
        return error.CdpTimeout;
    }
    pub fn call(self: *Socket, method: []const u8, params: anytype) !std.json.Parsed(Json) {
        self.sequence += 1;
        const message = try encode(.{ .id = self.sequence, .method = method, .params = params });
        defer a.free(message);
        if (c.WinHttpWebSocketSend(self.handle, c.WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE, @constCast(message.ptr), @intCast(message.len)) != 0) return error.WebSocketSendFailed;
        const deadline = c.GetTickCount64() + 6000;
        while (c.GetTickCount64() < deadline) {
            const raw = try self.receive();
            defer a.free(raw);
            const parsed = try std.json.parseFromSlice(Json, a, raw, .{ .allocate = .alloc_always });
            const id = field(parsed.value, "id");
            if (id != null and id.? == .integer and id.?.integer == self.sequence) {
                if (field(parsed.value, "error") != null) {
                    parsed.deinit();
                    return error.CdpRemoteError;
                }
                const result = field(parsed.value, "result") orelse .null;
                if (field(result, "exceptionDetails") != null) {
                    parsed.deinit();
                    return error.ScriptEvaluationFailed;
                }
                return parsed;
            }
            parsed.deinit();
        }
        return error.CdpTimeout;
    }
    pub fn eval(self: *Socket, expression: []const u8) !std.json.Parsed(Json) {
        return self.call("Runtime.evaluate", .{ .expression = expression, .returnByValue = true, .silent = true });
    }
};
pub fn allowed(url: []const u8) bool {
    const prefix = "https://gemini.google.com";
    if (!std.mem.startsWith(u8, url, prefix)) return false;
    const rest = url[prefix.len..];
    return rest.len == 0 or rest[0] == '/' or rest[0] == '?' or rest[0] == '#' or std.mem.startsWith(u8, rest, ":443/");
}
test "exact Gemini origin policy" {
    try std.testing.expect(allowed("https://gemini.google.com/app/abc"));
    try std.testing.expect(allowed("https://gemini.google.com:443/app"));
    try std.testing.expect(!allowed("https://gemini.google.com.evil/app"));
    try std.testing.expect(!allowed("https://gemini.google.com:8443/app"));
    try std.testing.expect(!allowed("https://gemini.google.com@evil/app"));
}

test "CDP Page.enable parameters encode as object" {
    const raw = try encode(.{ .id = 1, .method = "Page.enable", .params = .{ .enableFileChooserOpenedEvent = false } });
    defer a.free(raw);
    const parsed = try std.json.parseFromSlice(Json, a, raw, .{});
    defer parsed.deinit();
    try std.testing.expect(field(parsed.value, "params").? == .object);
}
