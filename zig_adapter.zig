const std = @import("std");
const w = @import("zig_win.zig");
const a = w.a;
const c = w.c;
const manifest = @embedFile("adapters.json");
const fixture = @embedFile("zig_adapter.bin");
const old = "if(n&&ST.includes(n))return n";
const new = "if(n&&ST.includes(n)&&!(n===\"remote-debugging-port\"&&t===\"--remote-debugging-port=9222\"&&e.includes(\"--remote-debugging-address=127.0.0.1\")))return n";
fn u32at(data: []const u8, index: usize) u32 {
    return std.mem.readInt(u32, data[index..][0..4], .little);
}

const original_names = [_][]const u8{ "Gemini.exe", "resources/app.asar" };
pub fn originalPatched(source: []const u8) !bool {
    var old_count: usize = 0;
    var new_count: usize = 0;
    for (original_names) |name| {
        const path = try w.join(source, name);
        defer a.free(path);
        const got = try w.fileSha(path);
        const previous = try expected(false, name);
        defer a.free(previous);
        const patched = try expected(true, name);
        defer a.free(patched);
        if (std.mem.eql(u8, &got, previous)) old_count += 1 else if (std.mem.eql(u8, &got, patched)) new_count += 1 else return error.UnknownOriginalFilesDoNotOverwrite;
    }
    if (old_count == 2) return false;
    if (new_count == 2) return true;
    return error.PartialOriginalPatchUseRestore;
}
fn checkPair(folder: []const u8, patched: bool) !void {
    for (original_names) |name| {
        const path = try w.join(folder, name);
        defer a.free(path);
        try checkHash(path, patched, name);
    }
}
fn pairDir(path: []const u8) !void {
    try w.mkdir(path);
    const resources = try w.join(path, "resources");
    defer a.free(resources);
    try w.mkdir(resources);
}
fn pairCopy(from: []const u8, to: []const u8) !void {
    try pairDir(to);
    for (original_names) |name| {
        const src = try w.join(from, name);
        defer a.free(src);
        const dst = try w.join(to, name);
        defer a.free(dst);
        try w.copyFile(src, dst);
    }
}
pub fn backupPath(home: []const u8) ![]u8 {
    return w.join(home, "original-backup-1.24.1");
}
fn backupOriginal(source: []const u8, home: []const u8) ![]u8 {
    const backup = try backupPath(home);
    errdefer a.free(backup);
    if (try w.attrs(backup) != null) {
        try checkPair(backup, false);
        return backup;
    }
    const stage = try std.fmt.allocPrint(a, "{s}\\.original-backup-{d}", .{ home, c.GetCurrentProcessId() });
    defer a.free(stage);
    if (try w.attrs(stage) != null) return error.BackupStageExists;
    defer if ((w.attrs(stage) catch null) != null) {
        w.removeTree(stage) catch {};
    };
    try pairCopy(source, stage);
    try checkPair(stage, false);
    try w.move(stage, backup, false);
    return backup;
}
// Each rename is atomic, but the two-file update is not. The durable backup and
// marker make mixed states recoverable after process/power loss via --restore-original.
fn installPair(source: []const u8, incoming: []const u8, backup: []const u8, restoring: bool) !void {
    var locks: [2]c.HANDLE = .{ null, null };
    var newlocks: [2]c.HANDLE = .{ null, null };
    defer for (locks) |h| {
        if (h != null) _ = c.CloseHandle(h);
    };
    defer for (newlocks) |h| {
        if (h != null) _ = c.CloseHandle(h);
    };
    for (original_names, 0..) |name, index| {
        const path = try w.join(source, name);
        defer a.free(path);
        locks[index] = try w.lockForReplace(path);
        const got = try w.handleSha(locks[index]);
        const previous = try expected(false, name);
        defer a.free(previous);
        const patched = try expected(true, name);
        defer a.free(patched);
        if ((!restoring and !std.mem.eql(u8, &got, previous)) or
            (restoring and !std.mem.eql(u8, &got, previous) and !std.mem.eql(u8, &got, patched))) return error.OriginalChangedDuringPatch;
        const pending = try w.join(incoming, name);
        defer a.free(pending);
        newlocks[index] = try w.lockForReplace(pending);
        const expected_new = try expected(!restoring, name);
        defer a.free(expected_new);
        const actual_new = try w.handleSha(newlocks[index]);
        if (!std.mem.eql(u8, &actual_new, expected_new)) return error.PendingPatchHashMismatch;
    }
    // Windows may reject replacing an existing pathname while either file is
    // open, even with FILE_SHARE_DELETE. Finish exclusive/hash preflight first,
    // then release handles and recheck the app immediately before the renames.
    for (&locks) |*h| {
        _ = c.CloseHandle(h.*);
        h.* = null;
    }
    for (&newlocks) |*h| {
        _ = c.CloseHandle(h.*);
        h.* = null;
    }
    const app = try w.join(source, "Gemini.exe");
    defer a.free(app);
    try w.ensureStopped(app);
    var completed: usize = 0;
    for (original_names) |name| {
        const pending = try w.join(incoming, name);
        defer a.free(pending);
        const target = try w.join(source, name);
        defer a.free(target);
        w.move(pending, target, true) catch |err| {
            // Roll back replaced files on ordinary errors. On failure leave the
            // verified backup and transaction marker for explicit recovery.
            for (original_names[0..completed]) |done| {
                const prior = try w.join(backup, done);
                defer a.free(prior);
                const rollback = try w.join(incoming, done);
                defer a.free(rollback);
                const original = try w.join(source, done);
                defer a.free(original);
                try w.copyFile(prior, rollback);
                w.move(rollback, original, true) catch return error.RollbackFailedUseRestoreOriginal;
            }
            return err;
        };
        completed += 1;
    }
}
pub fn originalPatch(source: []const u8, home: []const u8, restoring: bool) !void {
    try metadata(source);
    const exe = try w.join(source, "Gemini.exe");
    defer a.free(exe);
    try w.ensureStopped(exe);
    const backup = if (restoring) try backupPath(home) else blk: {
        if (try originalPatched(source)) {
            const b = try backupPath(home);
            defer a.free(b);
            try checkPair(b, false);
            return;
        }
        try identify(source);
        break :blk try backupOriginal(source, home);
    };
    defer a.free(backup);
    try checkPair(backup, false);
    const stage = try std.fmt.allocPrint(a, "{s}\\.original-patch-{d}-{d}", .{ home, c.GetCurrentProcessId(), c.GetTickCount64() });
    defer a.free(stage);
    if (try w.attrs(stage) != null) return error.PatchStageExists;
    defer if ((w.attrs(stage) catch null) != null) {
        w.removeTree(stage) catch {};
    };
    if (restoring) try pairCopy(backup, stage) else {
        try pairDir(stage);
        try patchFiles(backup, stage);
    }
    try checkPair(stage, !restoring);
    const marker = try w.join(home, "original-transaction.json");
    defer a.free(marker);
    try w.write(marker, if (restoring) "{\"version\":\"1.24.1\",\"operation\":\"restore\",\"phase\":\"replacing\"}" else "{\"version\":\"1.24.1\",\"operation\":\"patch\",\"phase\":\"replacing\"}");
    try installPair(source, stage, backup, restoring);
    try identifyMode(source, !restoring);
    try w.write(marker, if (restoring) "{\"version\":\"1.24.1\",\"phase\":\"restored\"}" else "{\"version\":\"1.24.1\",\"phase\":\"patched\"}");
}

pub fn testOriginal(source: []const u8, home: []const u8) !void {
    const stage = try std.fmt.allocPrint(a, "{s}\\.original-test-{d}", .{ home, c.GetCurrentProcessId() });
    defer a.free(stage);
    if (try w.attrs(stage) != null) return error.TestDirectoryExists;
    defer if ((w.attrs(stage) catch null) != null) {
        w.removeTree(stage) catch {};
    };
    try w.mkdir(stage);
    const target = try w.join(stage, "app-1.24.1");
    defer a.free(target);
    try pairCopy(source, target);
    const info = try w.join(source, "GEMINI_BUILD_INFO.txt");
    defer a.free(info);
    const info_copy = try w.join(target, "GEMINI_BUILD_INFO.txt");
    defer a.free(info_copy);
    try w.copyFile(info, info_copy);
    const locked_path = try w.join(target, "Gemini.exe");
    defer a.free(locked_path);
    const held = try w.open(locked_path, false);
    try std.testing.expectError(error.CloseOriginalGeminiFirst, originalPatch(target, stage, false));
    _ = c.CloseHandle(held);
    try originalPatch(target, stage, false);
    try identifyMode(target, true);
    try originalPatch(target, stage, false); // Idempotent, backup never overwritten.
    try originalPatch(target, stage, true);
    try identify(target);
    // Simulate a crash between two renames: restoring accepts pinned mixed states.
    const temp = try w.join(stage, "mixed");
    defer a.free(temp);
    try pairDir(temp);
    const back = try backupPath(stage);
    defer a.free(back);
    try patchFiles(back, temp);
    const p = try w.join(temp, "resources/app.asar");
    defer a.free(p);
    const t = try w.join(target, "resources/app.asar");
    defer a.free(t);
    try w.move(p, t, true);
    try originalPatch(target, stage, true);
    try identify(target);
    try w.write(locked_path, "unknown external modification");
    try std.testing.expectError(error.OriginalChangedDuringPatch, originalPatch(target, stage, true));
}
pub fn expected(patched: bool, name: []const u8) ![]const u8 {
    const p = try std.json.parseFromSlice(std.json.Value, a, manifest, .{});
    defer p.deinit();
    const value = p.value.object.get("adapters").?.object.get("1.24.1").?.object.get(if (patched) "patched" else "source").?.object.get(name) orelse return error.ManifestEntryMissing;
    return a.dupe(u8, value.string);
}
fn checkHash(path: []const u8, patched: bool, name: []const u8) !void {
    const want = try expected(patched, name);
    defer a.free(want);
    const got = try w.fileSha(path);
    if (!std.mem.eql(u8, &got, want)) return error.BuildHashMismatch;
}
pub fn identify(source: []const u8) !void {
    try identifyMode(source, false);
}
pub fn identifyMode(source: []const u8, patched: bool) !void {
    try metadata(source);
    for (original_names) |name| {
        const path = try w.join(source, name);
        defer a.free(path);
        try checkHash(path, patched, name);
    }
}
fn metadata(source: []const u8) !void {
    const info_path = try w.join(source, "GEMINI_BUILD_INFO.txt");
    defer a.free(info_path);
    const info = try w.read(info_path, 1024);
    defer a.free(info);
    var version_ok = false;
    var arch = false;
    var lines = std.mem.tokenizeAny(u8, info, "\r\n");
    while (lines.next()) |line| {
        if (std.mem.eql(u8, line, "version=1.24.1")) version_ok = true;
        if (std.mem.eql(u8, line, "arch=x64")) arch = true;
    }
    if (!version_ok or !arch) return error.UnsupportedBuild;
}
fn version(name: []const u8) ?[3]u32 {
    if (!std.mem.startsWith(u8, name, "app-")) return null;
    var parts = std.mem.splitScalar(u8, name[4..], '.');
    var v: [3]u32 = undefined;
    for (&v) |*n| n.* = std.fmt.parseInt(u32, parts.next() orelse return null, 10) catch return null;
    if (parts.next() != null) return null;
    return v;
}
fn findNewestAppIn(base: []const u8) !?[]u8 {
    const es = w.list(base) catch return null;
    defer w.freeList(es);
    var newest: ?[3]u32 = null;
    var chosen: ?[]const u8 = null;
    for (es) |e| {
        if (!e.directory) continue;
        if (version(e.name)) |v| {
            var higher = newest == null;
            if (newest) |n| {
                for (v, n) |x, y| {
                    if (x != y) {
                        higher = x > y;
                        break;
                    }
                }
            }
            if (higher) {
                newest = v;
                chosen = e.name;
            }
        }
    }
    if (chosen) |name| return try w.join(base, name);
    return null;
}

pub fn sourceDir(root: []const u8, explicit: ?[]const u8) ![]u8 {
    if (explicit) |name| {
        if (version(name) == null or std.mem.indexOfAny(u8, name, "/\\:") != null) return error.InvalidSource;
        const local_path = try w.join(root, name);
        if ((w.attrs(local_path) catch null) != null) return local_path;
        a.free(local_path);
        if (try w.defaultGeminiInstallDir()) |install_dir| {
            defer a.free(install_dir);
            return w.join(install_dir, name);
        }
        return w.join(root, name);
    }
    if (try findNewestAppIn(root)) |found| return found;
    if (try w.defaultGeminiInstallDir()) |install_dir| {
        defer a.free(install_dir);
        if (try findNewestAppIn(install_dir)) |found| return found;
    }
    return error.ApplicationNotFound;
}
pub fn validate(source: []const u8, dest: []const u8, relative: []const u8) !void {
    const es = try w.list(source);
    defer w.freeList(es);
    const ds = try w.list(dest);
    defer w.freeList(ds);
    if (es.len != ds.len) return error.CopyFileSetMismatch;
    for (es) |e| {
        const f = try w.join(source, e.name);
        defer a.free(f);
        const t = try w.join(dest, e.name);
        defer a.free(t);
        const rel = if (relative.len == 0) try a.dupe(u8, e.name) else try std.fmt.allocPrint(a, "{s}/{s}", .{ relative, e.name });
        defer a.free(rel);
        const attr = try w.attrs(t) orelse return error.CopyFileSetMismatch;
        if (e.directory != (attr & c.FILE_ATTRIBUTE_DIRECTORY != 0)) return error.CopyFileSetMismatch;
        if (e.directory) {
            try validate(f, t, rel);
            continue;
        }
        if (std.mem.eql(u8, rel, "Gemini.exe") or std.mem.eql(u8, rel, "resources/app.asar")) {
            try checkHash(t, true, rel);
        } else {
            const x = try w.fileSha(f);
            const y = try w.fileSha(t);
            if (!std.mem.eql(u8, &x, &y)) return error.CopyHashMismatch;
        }
    }
}
fn replaceUnique(data: []const u8, needle: []const u8, replacement: []const u8) ![]u8 {
    const i = std.mem.indexOf(u8, data, needle) orelse return error.PatchAnchorMissing;
    if (std.mem.indexOf(u8, data[i + needle.len ..], needle) != null) return error.PatchAnchorNotUnique;
    const out = try a.alloc(u8, data.len - needle.len + replacement.len);
    @memcpy(out[0..i], data[0..i]);
    @memcpy(out[i..][0..replacement.len], replacement);
    @memcpy(out[i + replacement.len ..], data[i + needle.len ..]);
    return out;
}
fn patchFiles(source: []const u8, stage: []const u8) !void {
    const asarpath = try w.join(source, "resources/app.asar");
    defer a.free(asarpath);
    const raw = try w.read(asarpath, 256 * 1024 * 1024);
    defer a.free(raw);
    const base = u32at(fixture, 0);
    const offset = u32at(fixture, 4);
    const size = u32at(fixture, 8);
    const newbase = u32at(fixture, 12);
    if (base != 8 + u32at(raw, 4) or fixture.len != 16 + newbase or base + offset + size > raw.len) return error.AdapterResourceInvalid;
    const main = try replaceUnique(raw[base + offset ..][0..size], old, new);
    defer a.free(main);
    const outputpath = try w.join(stage, "resources/app.asar");
    defer a.free(outputpath);
    const file = try w.open(outputpath, true);
    defer _ = c.CloseHandle(file);
    try w.writeHandle(file, fixture[16..]);
    try w.writeHandle(file, raw[base..][0..offset]);
    try w.writeHandle(file, main);
    try w.writeHandle(file, raw[base + offset + size ..]);
    const exepath = try w.join(source, "Gemini.exe");
    defer a.free(exepath);
    const exe = try w.read(exepath, 512 * 1024 * 1024);
    defer a.free(exe);
    const oldhash = w.sha(raw[16..][0..u32at(raw, 12)]);
    const newhash = w.sha(fixture[32..][0..u32at(fixture[16..], 12)]);
    const marker = try std.fmt.allocPrint(a, "\"value\":\"{s}\"", .{oldhash});
    defer a.free(marker);
    const replaced = try std.fmt.allocPrint(a, "\"value\":\"{s}\"", .{newhash});
    defer a.free(replaced);
    const patched = try replaceUnique(exe, marker, replaced);
    defer a.free(patched);
    const outputexe = try w.join(stage, "Gemini.exe");
    defer a.free(outputexe);
    try w.write(outputexe, patched);
}
pub fn prepare(source: []const u8, home: []const u8) ![]u8 {
    const dest = try w.join(home, "app-1.24.1");
    errdefer a.free(dest);
    if (try w.attrs(dest) != null) {
        try validate(source, dest, "");
        return dest;
    }
    const stage = try std.fmt.allocPrint(a, "{s}\\.zig-staging-{d}-{d}", .{ home, c.GetCurrentProcessId(), c.GetTickCount64() });
    defer a.free(stage);
    errdefer if ((w.attrs(stage) catch null) != null) {
        w.removeTree(stage) catch {};
    };
    try w.copyTree(source, stage);
    if (!try originalPatched(source)) try patchFiles(source, stage);
    try validate(source, stage, "");
    try w.move(stage, dest, false);
    return dest;
}
pub fn testPatch(source: []const u8, home: []const u8) !void {
    const stage = try std.fmt.allocPrint(a, "{s}\\.zig-test-{d}", .{ home, c.GetCurrentProcessId() });
    defer a.free(stage);
    if (try w.attrs(stage) != null) return error.TestDirectoryExists;
    defer if ((w.attrs(stage) catch null) != null) {
        w.removeTree(stage) catch {};
    };
    try w.copyTree(source, stage);
    try patchFiles(source, stage);
    try validate(source, stage, "");
}

test "unique patch guards and version syntax" {
    const out = try replaceUnique("abc def", "def", "XYZ");
    defer a.free(out);
    try std.testing.expectEqualStrings("abc XYZ", out);
    try std.testing.expectError(error.PatchAnchorNotUnique, replaceUnique("xx", "x", "y"));
    try std.testing.expectError(error.PatchAnchorMissing, replaceUnique("x", "z", "y"));
    try std.testing.expect(version("app-1.24.1") != null);
    try std.testing.expect(version("app-1.24.1/../x") == null);
}
