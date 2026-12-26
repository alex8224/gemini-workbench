const std = @import("std");
const w = @import("zig_win.zig");
const a = w.a;
const c = w.c;
const manifest = @embedFile("adapters.json");
// One static resource per supported build: [16-byte header][patched asar header].
// Each resource pins the asar header that the patched module produces, so the
// exe-side expected header digest can be rewritten without re-deriving the asar.
const fixture = @embedFile("zig_adapter.bin");
const fixture_1_26_0 = @embedFile("zig_adapter_1_26_0.bin");
const fixture_1_27_4 = @embedFile("zig_adapter_1_27_4.bin");
const fixture_1_29_3 = @embedFile("zig_adapter_1_29_3.bin");
const old = "if(n&&ST.includes(n))return n";
const new = "if(n&&ST.includes(n)&&!(n===\"remote-debugging-port\"&&t===\"--remote-debugging-port=9222\"&&e.includes(\"--remote-debugging-address=127.0.0.1\")))return n";
// 1.26.0 renamed the module-local helpers (iB/J9/Y9) and swapped the minified
// argument names of the command-line loop (t = argument array, e = argument).
// The guard is unchanged in meaning: only an explicit loopback 9222 pair is
// allowed, every other debugging/network-override switch stays rejected.
const old_1_26_0 = "function iB(t){if(!Array.isArray(t))return null;for(let e of t){let n=J9(e);if(n&&Y9.includes(n))return n}return null}";
const new_1_26_0 = "function iB(t){if(!Array.isArray(t))return null;for(let e of t){let n=J9(e);if(n&&Y9.includes(n)&&!(n===\"remote-debugging-port\"&&e===\"--remote-debugging-port=9222\"&&t.includes(\"--remote-debugging-address=127.0.0.1\")))return n}return null}";
// 1.27.4 keeps the same guard shape and argument roles but renamed the minified
// helpers again (s7/r7), so only the identifier text differs from 1.26.0.
const old_1_27_4 = "function iB(t){if(!Array.isArray(t))return null;for(let e of t){let n=s7(e);if(n&&r7.includes(n))return n}return null}";
const new_1_27_4 = "function iB(t){if(!Array.isArray(t))return null;for(let e of t){let n=s7(e);if(n&&r7.includes(n)&&!(n===\"remote-debugging-port\"&&e===\"--remote-debugging-port=9222\"&&t.includes(\"--remote-debugging-address=127.0.0.1\")))return n}return null}";
// 1.29.3 keeps the same guard shape in src/main.js with renamed minified
// helpers (t2/HJ/UJ), still allowing only the loopback 9222 pair.
const old_1_29_3 = "function t2(t){if(!Array.isArray(t))return null;for(let e of t){let n=HJ(e);if(n&&UJ.includes(n))return n}return null}";
const new_1_29_3 = "function t2(t){if(!Array.isArray(t))return null;for(let e of t){let n=HJ(e);if(n&&UJ.includes(n)&&!(n===\"remote-debugging-port\"&&e===\"--remote-debugging-port=9222\"&&t.includes(\"--remote-debugging-address=127.0.0.1\")))return n}return null}";
const legacy_build = "1.24.1";
/// Per-build patch metadata. `legacy_original` marks the only build whose
/// backup/marker/mixed-state transaction is implemented and tested.
pub const Build = struct {
    version: []const u8,
    fixture_res: []const u8,
    old: []const u8,
    new: []const u8,
    legacy_original: bool,
};
const builds = [_]Build{
    .{ .version = legacy_build, .fixture_res = fixture, .old = old, .new = new, .legacy_original = true },
    .{ .version = "1.26.0", .fixture_res = fixture_1_26_0, .old = old_1_26_0, .new = new_1_26_0, .legacy_original = false },
    .{ .version = "1.27.4", .fixture_res = fixture_1_27_4, .old = old_1_27_4, .new = new_1_27_4, .legacy_original = false },
    .{ .version = "1.29.3", .fixture_res = fixture_1_29_3, .old = old_1_29_3, .new = new_1_29_3, .legacy_original = false },
};
/// Supported build chosen from the GEMINI_BUILD_INFO metadata. Never inferred
/// from a directory basename: staging/backup folders carry no metadata.
pub fn buildVersion(version_text: []const u8, arch: []const u8) !Build {
    if (!std.mem.eql(u8, arch, "x64")) return error.UnsupportedBuild;
    return buildFor(version_text) orelse error.UnsupportedBuild;
}
pub fn buildFor(version_text: []const u8) ?Build {
    for (builds) |b| {
        if (std.mem.eql(u8, b.version, version_text)) return b;
    }
    return null;
}
fn legacyBuild() Build {
    return buildFor(legacy_build).?;
}
fn u32at(data: []const u8, index: usize) u32 {
    if (index + 4 > data.len) return 0;
    return std.mem.readInt(u32, data[index..][0..4], .little);
}

const original_names = [_][]const u8{ "Gemini.exe", "resources/app.asar" };
pub fn originalPatched(source: []const u8) !bool {
    return originalPatchedFor(legacyBuild(), source);
}
/// Supported build of a source directory, read from GEMINI_BUILD_INFO.
pub fn buildOf(source: []const u8) !Build {
    const info = try metadataInfo(source);
    return buildVersion(info.version, info.arch);
}
/// Patch state of a source directory for any supported build. Fails closed on
/// unknown files, so an unrecognized pair is never overwritten or trusted.
pub fn isPatched(source: []const u8) !bool {
    return pairPatched(try buildOf(source), source);
}
/// Original-install identification is pinned to 1.24.1 hashes; other builds are
/// rejected instead of guessed so the backup/marker logic is never mismatched.
fn originalPatchedFor(build: Build, source: []const u8) !bool {
    if (!build.legacy_original) return error.OriginalOperationSupportedFor1241Only;
    return pairPatched(build, source);
}
fn pairPatched(build: Build, source: []const u8) !bool {
    var old_count: usize = 0;
    var new_count: usize = 0;
    for (original_names) |name| {
        const path = try w.join(source, name);
        defer a.free(path);
        const got = try w.fileSha(path);
        const previous = try expectedFor(build, false, name);
        defer a.free(previous);
        const patched = try expectedFor(build, true, name);
        defer a.free(patched);
        if (std.mem.eql(u8, &got, previous)) old_count += 1 else if (std.mem.eql(u8, &got, patched)) new_count += 1 else return error.UnknownOriginalFilesDoNotOverwrite;
    }
    if (old_count == 2) return false;
    if (new_count == 2) return true;
    return error.PartialOriginalPatchUseRestore;
}
fn checkPair(build: Build, folder: []const u8, patched: bool) !void {
    for (original_names) |name| {
        const path = try w.join(folder, name);
        defer a.free(path);
        try checkHash(build, path, patched, name);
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
fn backupOriginal(build: Build, source: []const u8, home: []const u8) ![]u8 {
    const backup = try backupPath(home);
    errdefer a.free(backup);
    if (try w.attrs(backup) != null) {
        try checkPair(build, backup, false);
        return backup;
    }
    const stage = try std.fmt.allocPrint(a, "{s}\\.original-backup-{d}", .{ home, c.GetCurrentProcessId() });
    defer a.free(stage);
    if (try w.attrs(stage) != null) return error.BackupStageExists;
    defer if ((w.attrs(stage) catch null) != null) {
        w.removeTree(stage) catch {};
    };
    try pairCopy(source, stage);
    try checkPair(build, stage, false);
    try w.move(stage, backup, false);
    return backup;
}
// Each rename is atomic, but the two-file update is not. The durable backup and
// marker make mixed states recoverable after process/power loss via --restore-original.
fn installPair(build: Build, source: []const u8, incoming: []const u8, backup: []const u8, restoring: bool) !void {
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
        const previous = try expectedFor(build, false, name);
        defer a.free(previous);
        const patched = try expectedFor(build, true, name);
        defer a.free(patched);
        if ((!restoring and !std.mem.eql(u8, &got, previous)) or
            (restoring and !std.mem.eql(u8, &got, previous) and !std.mem.eql(u8, &got, patched))) return error.OriginalChangedDuringPatch;
        const pending = try w.join(incoming, name);
        defer a.free(pending);
        newlocks[index] = try w.lockForReplace(pending);
        const expected_new = try expectedFor(build, !restoring, name);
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
    const info = try metadataInfo(source);
    const build = try buildVersion(info.version, info.arch);
    try originalPatchFor(build, source, home, restoring);
}
/// Legacy original-install patch/restore. Deliberately limited to 1.24.1: the
/// backup, marker and mixed-state recovery are only verified for that build.
pub fn originalPatchFor(build: Build, source: []const u8, home: []const u8, restoring: bool) !void {
    if (!build.legacy_original) return error.OriginalOperationSupportedFor1241Only;
    try metadata(source);
    try ensureBuild(build, source);
    const exe = try w.join(source, "Gemini.exe");
    defer a.free(exe);
    try w.ensureStopped(exe);
    const backup = if (restoring) try backupPath(home) else blk: {
        if (try originalPatchedFor(build, source)) {
            const b = try backupPath(home);
            defer a.free(b);
            try checkPair(build, b, false);
            return;
        }
        try identifyFor(build, source, false);
        break :blk try backupOriginal(build, source, home);
    };
    defer a.free(backup);
    try checkPair(build, backup, false);
    const stage = try std.fmt.allocPrint(a, "{s}\\.original-patch-{d}-{d}", .{ home, c.GetCurrentProcessId(), c.GetTickCount64() });
    defer a.free(stage);
    if (try w.attrs(stage) != null) return error.PatchStageExists;
    defer if ((w.attrs(stage) catch null) != null) {
        w.removeTree(stage) catch {};
    };
    if (restoring) try pairCopy(backup, stage) else {
        try pairDir(stage);
        try patchFilesFor(build, backup, stage);
    }
    try checkPair(build, stage, !restoring);
    const marker = try w.join(home, "original-transaction.json");
    defer a.free(marker);
    try w.write(marker, if (restoring) "{\"version\":\"1.24.1\",\"operation\":\"restore\",\"phase\":\"replacing\"}" else "{\"version\":\"1.24.1\",\"operation\":\"patch\",\"phase\":\"replacing\"}");
    try installPair(build, source, stage, backup, restoring);
    try identifyModeFor(build, source, !restoring);
    try w.write(marker, if (restoring) "{\"version\":\"1.24.1\",\"phase\":\"restored\"}" else "{\"version\":\"1.24.1\",\"phase\":\"patched\"}");
}

pub fn testOriginal(source: []const u8, home: []const u8) !void {
    const info = try metadataInfo(source);
    const build = try buildVersion(info.version, info.arch);
    try testOriginalFor(build, source, home);
}
fn testOriginalFor(build: Build, source: []const u8, home: []const u8) !void {
    if (!build.legacy_original) return error.OriginalOperationSupportedFor1241Only;
    try metadata(source);
    const stage = try std.fmt.allocPrint(a, "{s}\\.original-test-{d}", .{ home, c.GetCurrentProcessId() });
    defer a.free(stage);
    if (try w.attrs(stage) != null) return error.TestDirectoryExists;
    defer if ((w.attrs(stage) catch null) != null) {
        w.removeTree(stage) catch {};
    };
    try w.mkdir(stage);
    const target = try std.fmt.allocPrint(a, "{s}\\app-{s}", .{ stage, build.version });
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
    try std.testing.expectError(error.CloseOriginalGeminiFirst, originalPatchFor(build, target, stage, false));
    _ = c.CloseHandle(held);
    try originalPatchFor(build, target, stage, false);
    try identifyModeFor(build, target, true);
    try originalPatchFor(build, target, stage, false); // Idempotent, backup never overwritten.
    try originalPatchFor(build, target, stage, true);
    try identifyFor(build, target, false);
    // Simulate a crash between two renames: restoring accepts pinned mixed states.
    const temp = try w.join(stage, "mixed");
    defer a.free(temp);
    try pairDir(temp);
    const back = try backupPath(stage);
    defer a.free(back);
    try patchFilesFor(build, back, temp);
    const p = try w.join(temp, "resources/app.asar");
    defer a.free(p);
    const t = try w.join(target, "resources/app.asar");
    defer a.free(t);
    try w.move(p, t, true);
    try originalPatchFor(build, target, stage, true);
    try identifyFor(build, target, false);
    try w.write(locked_path, "unknown external modification");
    try std.testing.expectError(error.OriginalChangedDuringPatch, originalPatchFor(build, target, stage, true));
}
pub fn expected(patched: bool, name: []const u8) ![]const u8 {
    return expectedFor(legacyBuild(), patched, name);
}
/// Pinned manifest hash for one build/role/file. The legacy 1.24.1 lookup keeps
/// its exact previous form (including any local adapters.json edit); other builds
/// only ever answer from their own manifest entry.
pub fn expectedFor(build: Build, patched: bool, name: []const u8) ![]const u8 {
    const p = try std.json.parseFromSlice(std.json.Value, a, manifest, .{});
    defer p.deinit();
    const version_text = if (build.legacy_original) legacy_build else build.version;
    const value = p.value.object.get("adapters").?.object.get(version_text).?.object.get(if (patched) "patched" else "source").?.object.get(name) orelse return error.ManifestEntryMissing;
    return a.dupe(u8, value.string);
}
/// True when the manifest pins hashes for this version. Used by callers/tests
/// that must work before a build entry is added (never on the legacy path).
pub fn hasEntry(version_text: []const u8) bool {
    const p = std.json.parseFromSlice(std.json.Value, a, manifest, .{}) catch return false;
    defer p.deinit();
    const adapters = switch (p.value) {
        .object => |o| o.get("adapters") orelse return false,
        else => return false,
    };
    const entry = switch (adapters) {
        .object => |o| o.get(version_text) orelse return false,
        else => return false,
    };
    return entry == .object;
}
fn checkHash(build: Build, path: []const u8, patched: bool, name: []const u8) !void {
    const want = try expectedFor(build, patched, name);
    defer a.free(want);
    const got = try w.fileSha(path);
    if (!std.mem.eql(u8, &got, want)) return error.BuildHashMismatch;
}
pub fn identify(source: []const u8) !void {
    const info = try metadataInfo(source);
    const build = try buildVersion(info.version, info.arch);
    try identifyFor(build, source, false);
}
pub fn identifyMode(source: []const u8, patched: bool) !void {
    const info = try metadataInfo(source);
    const build = try buildVersion(info.version, info.arch);
    try identifyModeFor(build, source, patched);
}
fn identifyFor(build: Build, source: []const u8, patched: bool) !void {
    try metadata(source);
    try ensureBuild(build, source);
    try identifyModeFor(build, source, patched);
}
fn identifyModeFor(build: Build, source: []const u8, patched: bool) !void {
    try metadata(source);
    for (original_names) |name| {
        const path = try w.join(source, name);
        defer a.free(path);
        try checkHash(build, path, patched, name);
    }
}
const Metadata = struct { version: []const u8, arch: []const u8 };
fn metadataInfo(source: []const u8) !Metadata {
    const info_path = try w.join(source, "GEMINI_BUILD_INFO.txt");
    defer a.free(info_path);
    const info = try w.read(info_path, 1024);
    defer a.free(info);
    var version_text: ?[]const u8 = null;
    var arch: ?[]const u8 = null;
    var lines = std.mem.tokenizeAny(u8, info, "\r\n");
    while (lines.next()) |line| {
        if (std.mem.startsWith(u8, line, "version=")) version_text = line["version=".len..];
        if (std.mem.startsWith(u8, line, "arch=")) arch = line["arch=".len..];
    }
    return .{ .version = version_text orelse return error.UnsupportedBuild, .arch = arch orelse return error.UnsupportedBuild };
}
fn metadata(source: []const u8) !void {
    const info = try metadataInfo(source);
    _ = try buildVersion(info.version, info.arch);
}
/// Rejects a build argument that does not match this folder's GEMINI_BUILD_INFO.
fn ensureBuild(build: Build, source: []const u8) !void {
    const info = try metadataInfo(source);
    const actual = try buildVersion(info.version, info.arch);
    if (!std.mem.eql(u8, actual.version, build.version)) return error.BuildVersionMismatch;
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
    const info = try metadataInfo(source);
    const build = try buildVersion(info.version, info.arch);
    try validateFor(build, source, dest, relative);
}
/// Version is carried through the recursion instead of re-reading metadata.
fn validateFor(build: Build, source: []const u8, dest: []const u8, relative: []const u8) !void {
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
            try validateFor(build, f, t, rel);
            continue;
        }
        if (std.mem.eql(u8, rel, "Gemini.exe") or std.mem.eql(u8, rel, "resources/app.asar")) {
            try checkHash(build, t, true, rel);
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
/// Legacy 1.24.1 patcher (unchanged behavior, including the embedded resource).
pub fn patchFiles(source: []const u8, stage: []const u8) !void {
    return patchFilesFor(legacyBuild(), source, stage);
}
pub fn patchFilesFor(build: Build, source: []const u8, stage: []const u8) !void {
    const fixture_res = build.fixture_res;
    // Bounds-check the resource header before any slice: a truncated/absent
    // generated fixture must fail closed instead of indexing out of range.
    if (fixture_res.len < 32) return error.AdapterResourceInvalid;
    const base = u32at(fixture_res, 0);
    const offset = u32at(fixture_res, 4);
    const size = u32at(fixture_res, 8);
    const newbase = u32at(fixture_res, 12);
    // The resource holds only the asar header; the module lives in the real asar,
    // so base+offset+size is bounded against that file, not against the resource.
    if (fixture_res.len != 16 + @as(usize, newbase)) return error.AdapterResourceInvalid;
    const header_len = u32at(fixture_res[16..], 4);
    if (@as(usize, header_len) + 8 > newbase or @as(usize, u32at(fixture_res[16..], 12)) + 32 > 16 + @as(usize, newbase)) return error.AdapterResourceInvalid;
    const asarpath = try w.join(source, "resources/app.asar");
    defer a.free(asarpath);
    const raw = try w.read(asarpath, 256 * 1024 * 1024);
    defer a.free(raw);
    if (raw.len < 32 or @as(usize, 8) + u32at(raw, 4) > raw.len or @as(usize, 16) + u32at(raw, 12) > raw.len) return error.AdapterResourceInvalid;
    // `base` describes the header this build writes; the original module is read
    // at the source's own data offset, which differs when the patched header has
    // a different length (1.26.0 drops one padding byte).
    const orig_base = @as(usize, 8) + u32at(raw, 4);
    if (base != 8 + header_len or orig_base + offset + size > raw.len) return error.AdapterResourceInvalid;
    const main = try replaceUnique(raw[orig_base + offset ..][0..size], build.old, build.new);
    defer a.free(main);
    const outputpath = try w.join(stage, "resources/app.asar");
    defer a.free(outputpath);
    try writePatchedAsar(outputpath, fixture_res[16..], raw[orig_base..][0..offset], main, raw[orig_base + offset + size ..]);
    // Fail closed here instead of at application start: every header offset must
    // describe the file we just wrote, including entries stored after the module.
    try verifyAsarIntegrity(outputpath);
    const exepath = try w.join(source, "Gemini.exe");
    defer a.free(exepath);
    const exe = try w.read(exepath, 512 * 1024 * 1024);
    defer a.free(exe);
    if (exe.len < 32) return error.AdapterResourceInvalid;
    const oldhash = w.sha(raw[16..][0..u32at(raw, 12)]);
    const newhash = w.sha(fixture_res[32..][0..u32at(fixture_res[16..], 12)]);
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
/// Writes the patched asar and closes the handle before anything re-opens it:
/// a write handle that does not share write access blocks the integrity re-read.
fn writePatchedAsar(path: []const u8, header: []const u8, prefix: []const u8, module: []const u8, tail: []const u8) !void {
    const file = try w.open(path, true);
    defer _ = c.CloseHandle(file);
    try w.writeHandle(file, header);
    try w.writeHandle(file, prefix);
    try w.writeHandle(file, module);
    try w.writeHandle(file, tail);
}
/// Isolated-copy directory for one build: `app-{version}` under the launcher root.
/// Recomputes the integrity map declared by the asar header. A module that grew
/// while later entries kept their old offsets produces content at the wrong
/// position, which the application rejects with an ASAR integrity violation, so
/// the patch is verified before it is ever launched.
fn verifyAsarIntegrity(path: []const u8) !void {
    const data = try w.read(path, 256 * 1024 * 1024);
    defer a.free(data);
    if (data.len < 32) return error.AsarIntegrityMismatch;
    const base = 8 + @as(usize, u32at(data, 4));
    const json_len = @as(usize, u32at(data, 12));
    if (base > data.len or 16 + json_len > data.len) return error.AsarIntegrityMismatch;
    const parsed = std.json.parseFromSlice(std.json.Value, a, data[16..][0..json_len], .{}) catch return error.AsarIntegrityMismatch;
    defer parsed.deinit();
    try verifyAsarNode(data, base, parsed.value);
}
fn verifyAsarNode(data: []const u8, base: usize, node: std.json.Value) !void {
    const files = switch (node) {
        .object => |o| o.get("files") orelse return,
        else => return error.AsarIntegrityMismatch,
    };
    var it = switch (files) {
        .object => |o| o.iterator(),
        else => return error.AsarIntegrityMismatch,
    };
    while (it.next()) |entry| {
        const item = entry.value_ptr.*;
        const obj = switch (item) {
            .object => |o| o,
            else => return error.AsarIntegrityMismatch,
        };
        if (obj.get("files") != null) {
            try verifyAsarNode(data, base, item);
            continue;
        }
        const offset_text = switch (obj.get("offset") orelse continue) {
            .string => |s| s,
            else => return error.AsarIntegrityMismatch,
        };
        const offset = std.fmt.parseInt(usize, offset_text, 10) catch return error.AsarIntegrityMismatch;
        const size = switch (obj.get("size") orelse continue) {
            .integer => |v| std.math.cast(usize, v) orelse return error.AsarIntegrityMismatch,
            else => return error.AsarIntegrityMismatch,
        };
        if (base + offset + size > data.len) return error.AsarIntegrityMismatch;
        const integrity = switch (obj.get("integrity") orelse continue) {
            .object => |o| o,
            else => continue,
        };
        const want = switch (integrity.get("hash") orelse continue) {
            .string => |s| s,
            else => return error.AsarIntegrityMismatch,
        };
        const got = w.sha(data[base + offset ..][0..size]);
        if (!std.mem.eql(u8, &got, want)) return error.AsarIntegrityMismatch;
    }
}
pub fn destPath(home: []const u8, version_text: []const u8) ![]u8 {
    if (buildFor(version_text) == null) return error.UnsupportedBuild;
    return std.fmt.allocPrint(a, "{s}\\app-{s}", .{ home, version_text });
}
pub fn prepare(source: []const u8, home: []const u8) ![]u8 {
    const info = try metadataInfo(source);
    const build = try buildVersion(info.version, info.arch);
    return prepareFor(build, source, home);
}
pub fn prepareFor(build: Build, source: []const u8, home: []const u8) ![]u8 {
    try metadata(source);
    try ensureBuild(build, source);
    const dest = try destPath(home, build.version);
    errdefer a.free(dest);
    if (try w.attrs(dest) != null) {
        try validateFor(build, source, dest, "");
        return dest;
    }
    const stage = try std.fmt.allocPrint(a, "{s}\\.zig-staging-{d}-{d}", .{ home, c.GetCurrentProcessId(), c.GetTickCount64() });
    defer a.free(stage);
    errdefer if ((w.attrs(stage) catch null) != null) {
        w.removeTree(stage) catch {};
    };
    try w.copyTree(source, stage);
    // A copy of an already-patched original stays as-is; an unpatched source is
    // patched in the stage. Legacy originals are the only ones recognized, and
    // their check fails closed for other builds (they simply get patched).
    if (build.legacy_original and try originalPatchedFor(build, source)) {} else try patchFilesFor(build, source, stage);
    try validateFor(build, source, stage, "");
    try w.move(stage, dest, false);
    return dest;
}
pub fn testPatch(source: []const u8, home: []const u8) !void {
    const info = try metadataInfo(source);
    const build = try buildVersion(info.version, info.arch);
    try testPatchFor(build, source, home);
}
pub fn testPatchFor(build: Build, source: []const u8, home: []const u8) !void {
    try metadata(source);
    try ensureBuild(build, source);
    const stage = try std.fmt.allocPrint(a, "{s}\\.zig-test-{d}", .{ home, c.GetCurrentProcessId() });
    defer a.free(stage);
    if (try w.attrs(stage) != null) return error.TestDirectoryExists;
    defer if ((w.attrs(stage) catch null) != null) {
        w.removeTree(stage) catch {};
    };
    try w.copyTree(source, stage);
    try patchFilesFor(build, source, stage);
    try validateFor(build, source, stage, "");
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

test "build selection comes from metadata and rejects unknown builds" {
    const legacy = try buildVersion("1.24.1", "x64");
    try std.testing.expectEqualStrings("1.24.1", legacy.version);
    try std.testing.expect(legacy.legacy_original);
    try std.testing.expectError(error.UnsupportedBuild, buildVersion("1.25.0", "x64"));
    try std.testing.expectError(error.UnsupportedBuild, buildVersion("1.24.1", "arm64"));
    try std.testing.expectError(error.UnsupportedBuild, buildVersion("app-1.24.1", "x64"));
    try std.testing.expectError(error.UnsupportedBuild, buildVersion("1.24.1", ""));
    try std.testing.expectError(error.UnsupportedBuild, buildVersion("", "x64"));
    try std.testing.expect(buildFor("1.26.0") != null);
    if (buildFor("1.26.0")) |b| try std.testing.expect(!b.legacy_original);
    try std.testing.expect(buildFor("1.27.4") != null);
    if (buildFor("1.27.4")) |b| try std.testing.expect(!b.legacy_original);
    try std.testing.expect(buildFor("1.29.3") != null);
    if (buildFor("1.29.3")) |b| try std.testing.expect(!b.legacy_original);
    // Newest supported build still resolves, and unknown newer builds do not.
    try std.testing.expectError(error.UnsupportedBuild, buildVersion("1.28.0", "x64"));
    try std.testing.expectError(error.UnsupportedBuild, buildVersion("1.30.0", "x64"));
    try std.testing.expectError(error.UnsupportedBuild, destPath(".", "9.9.9"));
    const dest = try destPath(".", "1.24.1");
    defer a.free(dest);
    try std.testing.expectEqualStrings(".\\app-1.24.1", dest);
    const dest_1274 = try destPath(".", "1.27.4");
    defer a.free(dest_1274);
    try std.testing.expectEqualStrings(".\\app-1.27.4", dest_1274);
    const dest_1293 = try destPath(".", "1.29.3");
    defer a.free(dest_1293);
    try std.testing.expectEqualStrings(".\\app-1.29.3", dest_1293);
}

test "legacy 1.24.1 anchors keep their pinned shape" {
    try std.testing.expectEqualStrings("if(n&&ST.includes(n))return n", old);
    try std.testing.expectEqual(@as(usize, 29), old.len);
    try std.testing.expectEqual(@as(usize, 149), new.len);
    // Legacy loop keeps its original argument roles (t = flag, e = array).
    try std.testing.expect(std.mem.indexOf(u8, new, "&&!(n===\"remote-debugging-port\"&&t===\"--remote-debugging-port=9222\"&&e.includes(\"--remote-debugging-address=127.0.0.1\")))return n") != null);
    try std.testing.expectEqualStrings(old, buildFor("1.24.1").?.old);
    try std.testing.expectEqualStrings(new, buildFor("1.24.1").?.new);
}

test "legacy fixture layout stays byte-compatible with the 1.24.1 asar" {
    const fx = fixture;
    try std.testing.expect(fx.len > 32);
    const base = u32at(fx, 0);
    const offset = u32at(fx, 4);
    const size = u32at(fx, 8);
    const newbase = u32at(fx, 12);
    try std.testing.expectEqual(@as(usize, fx.len), 16 + @as(usize, newbase));
    // See patchFiles: base = 8 + header_len, and fixture = 16 + header_len + main.
    try std.testing.expectEqual(base, 8 + u32at(fx[16..], 4));
    // The embedded main module is reserved at `offset` inside the asar body, so
    // (base + offset + size) points past the fixture until the real file is read.
    try std.testing.expectEqual(@as(usize, base) + offset + size, 311272);
    try std.testing.expect(@as(usize, fx.len) > @as(usize, base));
    try std.testing.expectEqual(@as(u32, 242674), size);
    try std.testing.expectEqual(@as(u32, 20458), offset);
    // Fixture layout: [16-byte header][asar header (u32@4 = len, u32@12 = hash len)]
    // [patched main module (u32@4 = len, u32@12 = hash len)].
    const header = fx[16..][0..newbase];
    const header_hash_len = u32at(header, 12);
    try std.testing.expectEqual(@as(u32, 48121), header_hash_len);
    try std.testing.expectEqual(@as(u32, 48128), u32at(header, 8));
    // The header keeps its 16-byte pickle prefix and 3 bytes of JSON padding.
    try std.testing.expectEqual(@as(usize, 3), @as(usize, header.len) - 16 - @as(usize, header_hash_len));
    // The patched resource carries the unpatched asar header (json unchanged),
    // the real header + its trailing integrity/padding block, and then the
    // patched main module image. Only the module length field may differ.
    const asar_header = header[0..@as(usize, header_hash_len)];
    try std.testing.expectEqual(@as(u32, 4), u32at(asar_header, 0));
    try std.testing.expectEqual(@as(u32, 48132), u32at(asar_header, 4));
    try std.testing.expect(std.mem.indexOf(u8, header, "\"main.js\":{\"size\":242794,\"offset\":\"20458\"") != null);
    try std.testing.expect(std.mem.startsWith(u8, asar_header[16..], "{\"files\":"));
    const main_index = std.mem.indexOf(u8, asar_header, "\"main.js\"") orelse return error.PatchAnchorMissing;
    const main_entry = asar_header[main_index..];
    const hash_key = std.mem.indexOf(u8, main_entry, "\"hash\":\"") orelse return error.PatchAnchorMissing;
    const main_hash = main_entry[hash_key + "\"hash\":\"".len ..][0..64];
    try std.testing.expectEqualStrings("7ce3e1be97ea05977386807fd67db7b90adb8d4926e97c7415512c7ffc4a5761", main_hash);
    // patchFiles rewrites the exe marker with sha256 of this exact header JSON,
    // so the resource digest is what pins the patched executable hash.
    try std.testing.expectEqualStrings("6bc488e8033dc2ae9e64851db53a4a069d2dcfe86a3dbedbb9fe5327fb5c7721", &w.sha(header[16..][0..header_hash_len]));
    try std.testing.expect(std.mem.endsWith(u8, header, "\x00\x00\x00"));
}

test "1.26.0 fixture layout matches the pinned asar header" {
    const fx = fixture_1_26_0;
    const base = u32at(fx, 0);
    const offset = u32at(fx, 4);
    const size = u32at(fx, 8);
    const newbase = u32at(fx, 12);
    try std.testing.expectEqual(@as(usize, fx.len), 16 + @as(usize, newbase));
    try std.testing.expectEqual(base, 8 + u32at(fx[16..], 4));
    try std.testing.expectEqual(@as(u32, 48415), base);
    try std.testing.expectEqual(@as(u32, 20458), offset);
    try std.testing.expectEqual(@as(u32, 727869), size);
    const header = fx[16..][0..newbase];
    const json_len = u32at(header, 12);
    try std.testing.expectEqual(@as(u32, 48399), json_len);
    // The rewritten header uses no padding: the JSON already fills the pickle.
    try std.testing.expectEqual(@as(usize, 0), @as(usize, header.len) - 16 - @as(usize, json_len));
    try std.testing.expect(std.mem.startsWith(u8, header[16..], "{\"files\":"));
    // The header only changes the patched module's length and integrity digest.
    try std.testing.expect(std.mem.indexOf(u8, header, "\"main.js\":{\"size\":727989,\"offset\":\"20458\"") != null);
    try std.testing.expect(std.mem.indexOf(u8, header, "\"hash\":\"6ff0cd8e039a7678b970ed6f5e72ca7c746a14505376460fc40d939f62cfb09c\"") != null);
    // The module grew by 120 bytes, so every entry stored after it must shift by
    // the same amount or the application reads misaligned content and fails its
    // own integrity check at launch.
    try std.testing.expect(std.mem.indexOf(u8, header, "\"top_bar.html\":{\"size\":2426,\"offset\":\"949902\"") != null);
    try std.testing.expect(std.mem.indexOf(u8, header, "\"streamz_client_bundle.js\":{\"size\":74482,\"offset\":\"875420\"") != null);
    try std.testing.expectEqualStrings("6b3a4d30a532bb1573fbbb464c3bc7acab1aac44bfe86cc4da4c573ca908bc5f", &w.sha(header[16..][0..json_len]));
    try std.testing.expectEqual(@as(usize, 120), new_1_26_0.len - old_1_26_0.len);
    try std.testing.expectEqual(@as(u32, 727869) + 120, 727989);
}

test "1.26.0 anchors replace uniquely and keep the expected lengths" {
    try std.testing.expectEqualStrings("function iB(t){if(!Array.isArray(t))return null;for(let e of t){let n=J9(e);if(n&&Y9.includes(n))return n}return null}", old_1_26_0);
    // The replacement keeps the original prefix up to the guard and only inserts
    // the loopback exception before the shared `)return n}` tail.
    try std.testing.expect(std.mem.startsWith(u8, new_1_26_0, "function iB(t){if(!Array.isArray(t))return null;for(let e of t){let n=J9(e);if(n&&Y9.includes(n)&&!"));
    try std.testing.expect(std.mem.endsWith(u8, new_1_26_0, ")))return n}return null}"));
    // The 1.26.0 loop keeps t = array and e = flag.
    try std.testing.expect(std.mem.indexOf(u8, new_1_26_0, "e===\"--remote-debugging-port=9222\"&&t.includes(\"--remote-debugging-address=127.0.0.1\")") != null);
    try std.testing.expect(std.mem.indexOf(u8, new_1_26_0, "ST.includes") == null);
    const patched = try replaceUnique(old_1_26_0, old_1_26_0, new_1_26_0);
    defer a.free(patched);
    try std.testing.expectEqualStrings(new_1_26_0, patched);
    try std.testing.expectEqual(old_1_26_0.len + (new_1_26_0.len - old_1_26_0.len), patched.len);
    // Only one occurrence exists, so a doubled anchor must fail closed.
    const doubled = try std.fmt.allocPrint(a, "{s}{s}", .{ old_1_26_0, old_1_26_0 });
    defer a.free(doubled);
    try std.testing.expectError(error.PatchAnchorNotUnique, replaceUnique(doubled, old_1_26_0, new_1_26_0));
    try std.testing.expectError(error.PatchAnchorMissing, replaceUnique("function iB(t){return null}", old_1_26_0, new_1_26_0));
    // Anchors must not collide: after patching, the old anchor is gone and the
    // result cannot be patched again (idempotency guard stays fail-closed).
    try std.testing.expectError(error.PatchAnchorMissing, replaceUnique(patched, old_1_26_0, new_1_26_0));
    try std.testing.expectError(error.PatchAnchorMissing, replaceUnique(patched, old, new));
    try std.testing.expectEqual(@as(usize, 118), old_1_26_0.len);
    try std.testing.expectEqual(@as(usize, 238), new_1_26_0.len);
}

test "manifest hashes are selected per build and per role" {
    const legacy = buildFor("1.24.1").?;
    const source_exe = try expectedFor(legacy, false, "Gemini.exe");
    defer a.free(source_exe);
    try std.testing.expectEqualStrings("3c088195ed36b58d30c75a80ff443ac0800cdadbcc3d44b9fb6284f96fe3fd8e", source_exe);
    const source_asar = try expectedFor(legacy, false, "resources/app.asar");
    defer a.free(source_asar);
    try std.testing.expectEqualStrings("7e8a8ff5a3109d6da6220480b545f9f12ea61102ae189e93b65b0cf917e10e0b", source_asar);
    const patched_exe = try expectedFor(legacy, true, "Gemini.exe");
    defer a.free(patched_exe);
    try std.testing.expectEqualStrings("4c0d2cc68a57afa5c5bdf670b34d7c887e16d2f56714e7c2c8cf65284e52746d", patched_exe);
    const patched_asar = try expectedFor(legacy, true, "resources/app.asar");
    defer a.free(patched_asar);
    try std.testing.expectEqualStrings("99706fd8ecb90c13f5811a87004ee5487c48aca7b63ee01efbb5d19f1891bab3", patched_asar);
    try std.testing.expectError(error.ManifestEntryMissing, expectedFor(legacy, true, "other.bin"));
    // The legacy build never reads another version's entry, so unknown builds
    // cannot silently inherit 1.24.1 hashes.
    try std.testing.expect(!std.mem.eql(u8, source_asar, patched_asar));
}

test "1.26.0 manifest hashes match the pinned upstream facts" {
    const build = buildFor("1.26.0").?;
    try std.testing.expect(hasEntry(build.version));
    const exe = try expectedFor(build, false, "Gemini.exe");
    defer a.free(exe);
    try std.testing.expectEqualStrings("36cee4f0d4cab50dc93af069cb23ed73461d5a4a281e0baf101e6cce5042afa0", exe);
    const asar = try expectedFor(build, false, "resources/app.asar");
    defer a.free(asar);
    try std.testing.expectEqualStrings("a62db14547f56aa85d04ea68a3cf1635dcd312f784dac90769000a8543aabdce", asar);
    // Patched output is what patchFiles writes from this fixture; it is pinned so
    // the isolated copy and the resource can never drift apart.
    const patched_exe = try expectedFor(build, true, "Gemini.exe");
    defer a.free(patched_exe);
    try std.testing.expectEqualStrings("02cdc9d897b3f904cf6cae5dfd2897751efbef71e295ff2cc91c27cfae64c22a", patched_exe);
    const patched_asar = try expectedFor(build, true, "resources/app.asar");
    defer a.free(patched_asar);
    try std.testing.expectEqualStrings("53a0d03bb9409537098bf4b318dd8647594d2da6761395fad2bf72db33b27e0a", patched_asar);
    const legacy = buildFor("1.24.1").?;
    const legacy_exe = try expectedFor(legacy, false, "Gemini.exe");
    defer a.free(legacy_exe);
    try std.testing.expect(!std.mem.eql(u8, exe, legacy_exe));
}

test "1.26.0 refuses the legacy-only original transaction" {
    const build = buildFor("1.26.0").?;
    try std.testing.expectError(error.OriginalOperationSupportedFor1241Only, originalPatchedFor(build, "."));
    try std.testing.expectError(error.OriginalOperationSupportedFor1241Only, originalPatchFor(build, ".", ".", false));
    try std.testing.expectError(error.OriginalOperationSupportedFor1241Only, originalPatchFor(build, ".", ".", true));
}

test "1.27.4 fixture layout matches the pinned asar header" {
    const fx = fixture_1_27_4;
    const base = u32at(fx, 0);
    const offset = u32at(fx, 4);
    const size = u32at(fx, 8);
    const newbase = u32at(fx, 12);
    try std.testing.expectEqual(@as(usize, fx.len), 16 + @as(usize, newbase));
    try std.testing.expectEqual(base, 8 + u32at(fx[16..], 4));
    try std.testing.expectEqual(@as(u32, 48415), base);
    // 1.27.4 moved the module further into the archive than 1.26.0.
    try std.testing.expectEqual(@as(u32, 21872), offset);
    try std.testing.expectEqual(@as(u32, 751010), size);
    const header = fx[16..][0..newbase];
    const json_len = u32at(header, 12);
    try std.testing.expectEqual(@as(u32, 48399), json_len);
    try std.testing.expectEqual(@as(usize, 0), @as(usize, header.len) - 16 - @as(usize, json_len));
    try std.testing.expect(std.mem.indexOf(u8, header, "\"main.js\":{\"size\":751130,\"offset\":\"21872\"") != null);
    try std.testing.expect(std.mem.indexOf(u8, header, "\"hash\":\"41eced06018711f4d7e48e0631bae5982a3adbfbc413250b01055cdb424be368\"") != null);
    // Entries stored after the module carry the shifted offset (+120).
    try std.testing.expect(std.mem.indexOf(u8, header, "\"top_bar.html\":{\"size\":2426,\"offset\":\"978965\"") != null);
    try std.testing.expectEqualStrings("55d40cf230248691aa1b62c357b3225aed2ff364ef74dc4c7b11aab2727142a6", &w.sha(header[16..][0..json_len]));
    try std.testing.expectEqual(@as(usize, 120), new_1_27_4.len - old_1_27_4.len);
    try std.testing.expectEqual(@as(u32, 751010) + 120, 751130);
}

test "1.27.4 anchors replace uniquely and stay loopback-only" {
    try std.testing.expectEqual(@as(usize, 118), old_1_27_4.len);
    try std.testing.expectEqual(@as(usize, 238), new_1_27_4.len);
    try std.testing.expect(std.mem.indexOf(u8, new_1_27_4, "e===\"--remote-debugging-port=9222\"&&t.includes(\"--remote-debugging-address=127.0.0.1\")") != null);
    // No other debugging or network-override switch is relaxed.
    for ([_][]const u8{ "disable-web-security", "load-extension", "proxy-server", "host-rules", "no-sandbox" }) |bad| {
        try std.testing.expect(std.mem.indexOf(u8, new_1_27_4, bad) == null);
    }
    const patched = try replaceUnique(old_1_27_4, old_1_27_4, new_1_27_4);
    defer a.free(patched);
    try std.testing.expectEqualStrings(new_1_27_4, patched);
    try std.testing.expectError(error.PatchAnchorMissing, replaceUnique(patched, old_1_27_4, new_1_27_4));
    // The 1.26.0 and 1.27.4 anchors must not be interchangeable.
    try std.testing.expectError(error.PatchAnchorMissing, replaceUnique(old_1_27_4, old_1_26_0, new_1_26_0));
}

test "1.27.4 manifest hashes are pinned and distinct" {
    const build = buildFor("1.27.4").?;
    try std.testing.expect(!build.legacy_original);
    try std.testing.expect(hasEntry(build.version));
    const exe = try expectedFor(build, false, "Gemini.exe");
    defer a.free(exe);
    try std.testing.expectEqualStrings("0a03f5313a1850b5dd4a95e5e819d15b570a4333c3c39ccf5ce9f59dc50c97d0", exe);
    const asar = try expectedFor(build, false, "resources/app.asar");
    defer a.free(asar);
    try std.testing.expectEqualStrings("d9ada58da2a692ded496d4a0f8469dca72112447e01394003d98f249a6db8401", asar);
    const patched_exe = try expectedFor(build, true, "Gemini.exe");
    defer a.free(patched_exe);
    try std.testing.expectEqualStrings("c83e63c0e52970d3638d3850cacc53f67106108afa98bcf7607c9d004ab09ba1", patched_exe);
    const patched_asar = try expectedFor(build, true, "resources/app.asar");
    defer a.free(patched_asar);
    try std.testing.expectEqualStrings("63f4652246049f3760903bac98d56a8bf438435614e8c71c7142f51ccaa43179", patched_asar);
    // Patching must never reuse another build's hashes or resource.
    try std.testing.expect(!std.mem.eql(u8, fixture_1_27_4, fixture_1_26_0));
    try std.testing.expectError(error.OriginalOperationSupportedFor1241Only, originalPatchedFor(build, "."));
    try std.testing.expectError(error.OriginalOperationSupportedFor1241Only, originalPatchFor(build, ".", ".", false));
}

test "1.29.3 fixture layout matches the pinned asar header" {
    const fx = fixture_1_29_3;
    const base = u32at(fx, 0);
    const offset = u32at(fx, 4);
    const size = u32at(fx, 8);
    const newbase = u32at(fx, 12);
    try std.testing.expectEqual(@as(usize, fx.len), 16 + @as(usize, newbase));
    try std.testing.expectEqual(base, 8 + u32at(fx[16..], 4));
    try std.testing.expectEqual(@as(u32, 48419), base);
    try std.testing.expectEqual(@as(u32, 21872), offset);
    try std.testing.expectEqual(@as(u32, 785092), size);
    const header = fx[16..][0..newbase];
    const json_len = u32at(header, 12);
    try std.testing.expectEqual(@as(u32, 48403), json_len);
    try std.testing.expectEqual(@as(usize, 0), @as(usize, header.len) - 16 - @as(usize, json_len));
    try std.testing.expect(std.mem.indexOf(u8, header, "\"main.js\":{\"size\":785212,\"offset\":\"21872\"") != null);
    try std.testing.expect(std.mem.indexOf(u8, header, "\"hash\":\"8a7437a1469178e3bd1c17e3a340c40dab1820b4a539cfe18ad29e53975124b1\"") != null);
    // Entries stored after src/main.js carry the shifted offset (+120).
    try std.testing.expect(std.mem.indexOf(u8, header, "\"top_bar.html\":{\"size\":2426,\"offset\":\"1017316\"") != null);
    try std.testing.expect(std.mem.indexOf(u8, header, "\"streamz_client_bundle.js\":{\"size\":80732,\"offset\":\"936584\"") != null);
    try std.testing.expectEqualStrings("01169e6030c0fa9a52f7ea72314bc598c5d7938d40f4373bcb703983ed989055", &w.sha(header[16..][0..json_len]));
    try std.testing.expectEqual(@as(usize, 120), new_1_29_3.len - old_1_29_3.len);
    try std.testing.expectEqual(@as(u32, 785092) + 120, 785212);
}

test "1.29.3 anchors replace uniquely and stay loopback-only" {
    try std.testing.expectEqual(@as(usize, 118), old_1_29_3.len);
    try std.testing.expectEqual(@as(usize, 238), new_1_29_3.len);
    try std.testing.expect(std.mem.indexOf(u8, new_1_29_3, "e===\"--remote-debugging-port=9222\"&&t.includes(\"--remote-debugging-address=127.0.0.1\")") != null);
    // No other debugging or network-override switch is relaxed.
    for ([_][]const u8{ "disable-web-security", "load-extension", "proxy-server", "host-rules", "no-sandbox", "bundled-web-dir" }) |bad| {
        try std.testing.expect(std.mem.indexOf(u8, new_1_29_3, bad) == null);
    }
    const patched = try replaceUnique(old_1_29_3, old_1_29_3, new_1_29_3);
    defer a.free(patched);
    try std.testing.expectEqualStrings(new_1_29_3, patched);
    try std.testing.expectError(error.PatchAnchorMissing, replaceUnique(patched, old_1_29_3, new_1_29_3));
    // The 1.27.4 and 1.29.3 anchors must not be interchangeable.
    try std.testing.expectError(error.PatchAnchorMissing, replaceUnique(old_1_29_3, old_1_27_4, new_1_27_4));
}

test "1.29.3 manifest hashes are pinned and distinct" {
    const build = buildFor("1.29.3").?;
    try std.testing.expect(!build.legacy_original);
    try std.testing.expect(hasEntry(build.version));
    const exe = try expectedFor(build, false, "Gemini.exe");
    defer a.free(exe);
    try std.testing.expectEqualStrings("2d33bfbadc4f09e93ee32a09cc8480890fde335889a78984986f598339d57e9d", exe);
    const asar = try expectedFor(build, false, "resources/app.asar");
    defer a.free(asar);
    try std.testing.expectEqualStrings("0d97f88904b821ad0b771e0fd134541170806f697780d503d0c635f7982916a4", asar);
    const patched_exe = try expectedFor(build, true, "Gemini.exe");
    defer a.free(patched_exe);
    try std.testing.expectEqualStrings("e3c2d414bcd478fcd033237d7b9e71341b4365c4a7bc7d78629f3808c861acac", patched_exe);
    const patched_asar = try expectedFor(build, true, "resources/app.asar");
    defer a.free(patched_asar);
    try std.testing.expectEqualStrings("745930fdc1f2736c9f74e72dc6580c7c203805f2979d0434f9e7ebcf59df3bf7", patched_asar);
    // Patching must never reuse another build's hashes or resource.
    try std.testing.expect(!std.mem.eql(u8, fixture_1_29_3, fixture_1_27_4));
    try std.testing.expectError(error.OriginalOperationSupportedFor1241Only, originalPatchedFor(build, "."));
    try std.testing.expectError(error.OriginalOperationSupportedFor1241Only, originalPatchFor(build, ".", ".", false));
}

test "asar integrity self-check rejects misaligned content" {
    var cwd_buf: [4096]u16 = undefined;
    const cwd_len = c.GetCurrentDirectoryW(cwd_buf.len, &cwd_buf);
    if (cwd_len == 0 or cwd_len >= cwd_buf.len) return error.CurrentDirectoryFailed;
    const cwd = try w.utf8(cwd_buf[0..cwd_len]);
    defer a.free(cwd);
    const dir = try std.fmt.allocPrint(a, "{s}\\.zig-test-asar-{d}", .{ cwd, c.GetCurrentProcessId() });
    defer a.free(dir);
    defer if ((w.attrs(dir) catch null) != null) {
        w.removeTree(dir) catch {};
    };
    try w.mkdir(dir);
    const path = try w.join(dir, "app.asar");
    defer a.free(path);
    // One file entry: the header claims "abc" at offset 0.
    const hash = w.sha("abc");
    const json = try std.fmt.allocPrint(a, "{{\"files\":{{\"a.txt\":{{\"size\":3,\"offset\":\"0\",\"integrity\":{{\"algorithm\":\"SHA256\",\"hash\":\"{s}\",\"blockSize\":4194304,\"blocks\":[\"{s}\"]}}}}}}}}", .{ hash, hash });
    defer a.free(json);
    const prelude = [4]u32{ 4, @intCast(json.len + 8), @intCast(json.len + 4), @intCast(json.len) };
    try writeAsar(path, prelude, json, "abc");
    try verifyAsarIntegrity(path);
    // Misaligned or altered content must be rejected instead of launched.
    try writeAsar(path, prelude, json, "abd");
    try std.testing.expectError(error.AsarIntegrityMismatch, verifyAsarIntegrity(path));
}
fn writeAsar(path: []const u8, prelude: [4]u32, json: []const u8, body: []const u8) !void {
    const file = try w.open(path, true);
    defer _ = c.CloseHandle(file);
    try w.writeHandle(file, std.mem.sliceAsBytes(prelude[0..]));
    try w.writeHandle(file, json);
    try w.writeHandle(file, body);
}
