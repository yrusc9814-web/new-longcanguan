package com.dafan.xiaoguan.security;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;

/**
 * Unit tests for the fixed-root physical erasure used by {@code LOCKED_PENDING_WIPE}.
 *
 * <p>Only the two roots handed in by the constructor are touched; every assertion is about what is
 * confirmed absent afterwards, because that is what decides whether the gate may be released.</p>
 */
public class LocalDataPurgeTest {

    @Rule
    public TemporaryFolder folder = new TemporaryFolder();

    private File databaseDir;
    private File filesDir;
    private LocalDataPurge purge;

    @Before
    public void setUp() throws IOException {
        databaseDir = folder.newFolder("databases");
        filesDir = folder.newFolder("files");
        purge = new LocalDataPurge(databaseDir, filesDir);
    }

    private static void write(File file, String content) throws IOException {
        File parent = file.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) throw new IOException("mkdirs");
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(content.getBytes(StandardCharsets.UTF_8));
        }
    }

    /**
     * Creates a real ancestor alias for {@code target} and returns the aliased view of it.
     *
     * <p>The alias is needed because on Android {@code /data/user/0} is an alias of
     * {@code /data/data}: the purge roots must be reachable under two path spellings, and the
     * JVM must see {@code getCanonicalPath()} differ from {@code getAbsolutePath()} while the
     * entry itself is an ordinary directory. A symlink or NTFS junction cannot model this on
     * Windows because {@code File.getCanonicalPath()} does not resolve reparse points (it keeps
     * the junction path), so a junction would not look like an alias at all. Instead, a path
     * spelling through the 8.3 short name of an ancestor is used: it is the same directory
     * under another absolute path whose canonical form differs, exactly the ancestor-alias
     * property under test. On Linux/CI a true symbolic link is created, which has the same
     * property.</p>
     *
     * @throws IOException when no alias mechanism is available, so the caller fails the test
     *     with a clear message instead of silently skipping an alias-dependent scenario.
     */
    private static File createAncestorAlias(File target) throws IOException {
        try {
            File linkParent = target.getParentFile();
            File link = new File(linkParent, target.getName() + "-alias");
            Files.createSymbolicLink(link.toPath(), target.toPath());
            File aliased = new File(link, "probe-entry");
            if (!aliased.getAbsolutePath().equals(aliased.getCanonicalPath())) return link;
            // A JVM whose canonical form resolves the link is fine too, but only if the link
            // itself still canonicalizes differently somewhere along the path (Linux behavior).
        } catch (UnsupportedOperationException | IOException | SecurityException ignored) {
            // Windows without symlink privilege: fall through to the 8.3 short-name alias.
        }
        File parent = target.getParentFile();
        ProcessBuilder builder = new ProcessBuilder(
            "cmd", "/c", "for %I in (\"" + parent.getAbsolutePath() + "\") do @echo %~sI"
        ).redirectErrorStream(true);
        Process process = builder.start();
        String output;
        try {
            output = new String(process.getInputStream().readAllBytes()).trim();
        } catch (IOException ex) {
            throw new IOException("could not read 8.3 short-name probe output", ex);
        }
        try {
            if (process.waitFor() != 0 || !output.contains("\\")) {
                throw new IOException("no 8.3 short-name alias available for " + parent
                    + " (cmd output: " + output + ")");
            }
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new IOException("8.3 short-name probe interrupted", ex);
        }
        File aliasedParent = new File(output);
        if (aliasedParent.getAbsolutePath().equals(aliasedParent.getCanonicalPath())) {
            throw new IOException("8.3 short name does not produce a distinct canonical path for " + parent);
        }
        return new File(aliasedParent, target.getName());
    }

    /** Verifies the alias is live: same directory, different absolute vs canonical spelling. */
    private static void assertLiveAlias(File aliasedTarget) throws IOException {
        if (!aliasedTarget.isDirectory()) {
            throw new AssertionError("alias must reach the same directory: " + aliasedTarget);
        }
        if (aliasedTarget.getAbsolutePath().equals(aliasedTarget.getCanonicalPath())) {
            throw new AssertionError("alias is not live: absolute=" + aliasedTarget.getAbsolutePath()
                + " canonical=" + aliasedTarget.getCanonicalPath());
        }
    }

    private void createFullLayout() throws IOException {
        write(new File(databaseDir, "dafanSQLite.db"), "db");
        write(new File(databaseDir, "dafanSQLite.db-wal"), "wal");
        write(new File(databaseDir, "dafanSQLite.db-shm"), "shm");
        write(new File(filesDir, "uploads/main/a.webp"), "main");
        write(new File(filesDir, "uploads/thumb/a.webp"), "thumb");
        write(new File(filesDir, "uploads-restore/staged/b.webp"), "staged");
        write(new File(filesDir, "uploads-restore/marker"), "1");
        write(new File(filesDir, "safety-backups/dafan-epoch-1-to-2.zip"), "zip");
        // Unrelated private data must survive: the purge is not a factory reset.
        write(new File(filesDir, "unrelated.txt"), "keep");
        write(new File(databaseDir, "another.db"), "keep");
        write(new File(filesDir, "security/gate-state.txt"), "keep");
    }

    @Test
    public void removesDatabaseFilesAndBothUploadTrees() throws IOException {
        createFullLayout();

        LocalDataPurge.PurgeReport report = purge.run();

        assertTrue(report.complete());
        assertTrue(report.databaseRemoved());
        assertTrue(report.uploadsRemoved());
        assertTrue(report.restoreRemoved());
        assertTrue(report.safetyBackupsRemoved());
        assertTrue(report.failed().isEmpty());
        assertFalse(new File(databaseDir, "dafanSQLite.db").exists());
        assertFalse(new File(databaseDir, "dafanSQLite.db-wal").exists());
        assertFalse(new File(databaseDir, "dafanSQLite.db-shm").exists());
        assertFalse(new File(filesDir, "uploads").exists());
        assertFalse(new File(filesDir, "uploads-restore").exists());
        assertFalse(new File(filesDir, "safety-backups").exists());
    }

    @Test
    public void keepsTheDurableRemovalNoticeOutsideThePurgeTargets() throws IOException {
        createFullLayout();
        File notice = new File(filesDir.getParentFile(), "no_backup/security/member-removed-notice.json");
        write(notice, "{\"version\":1,\"wipedAt\":\"2026-03-04T05:06:07.000Z\"}");

        purge.run();

        // The notice lives in no_backup/, not FilesDir: a complete purge must not erase it.
        assertTrue(notice.isFile());
    }

    @Test
    public void keepsUnrelatedFilesOutsideTheFixedTargets() throws IOException {
        createFullLayout();

        purge.run();

        assertTrue(new File(filesDir, "unrelated.txt").isFile());
        assertTrue(new File(databaseDir, "another.db").isFile());
        assertTrue(new File(filesDir, "security/gate-state.txt").isFile());
    }

    @Test
    public void isIdempotentWhenNothingIsLeft() {
        LocalDataPurge.PurgeReport report = purge.run();

        assertTrue(report.complete());
        assertTrue(report.failed().isEmpty());
        assertTrue(purge.run().complete());
    }

    @Test
    public void deletesJournalSiblingOfTheDatabase() throws IOException {
        write(new File(databaseDir, "dafanSQLite.db-journal"), "journal");

        assertTrue(purge.run().databaseRemoved());
        assertFalse(new File(databaseDir, "dafanSQLite.db-journal").exists());
    }

    @Test
    public void nestedEmptyDirectoriesAreRemovedRecursively() throws IOException {
        File deep = new File(filesDir, "uploads/a/b/c/d");
        assertTrue(deep.mkdirs());
        write(new File(deep, "x.webp"), "x");

        assertTrue(purge.run().complete());
        assertFalse(new File(filesDir, "uploads").exists());
    }

    @Test
    public void clearsOnlyWebViewProfileAndCacheOnColdStart() throws IOException {
        File data = folder.newFolder("app-data");
        File cache = new File(data, "cache");
        File local = new File(data, "app_webview/Default/Local Storage/leveldb/000003.log");
        File session = new File(data, "app_webview/Default/Session Storage/000003.log");
        File cached = new File(cache, "WebView/Default/cache-entry");
        File gate = new File(data, "no_backup/security/gate-state.txt");
        File unrelated = new File(cache, "unrelated");
        for (File file : new File[] { local, session, cached, gate, unrelated }) write(file, "test");

        assertTrue(LocalDataPurge.purgeWebViewProfile(data, cache));
        assertFalse(new File(data, "app_webview").exists());
        assertFalse(new File(cache, "WebView").exists());
        assertTrue(gate.isFile());
        assertTrue(unrelated.isFile());
        assertTrue(LocalDataPurge.purgeWebViewProfile(data, cache));
    }

    @Test
    public void completenessRequiresEveryTargetToBeAbsent() {
        // The report is the only signal the JS side trusts before unlocking the gate.
        assertTrue(new LocalDataPurge.PurgeReport(true, true, true, true, java.util.Collections.emptyList()).complete());
        assertFalse(new LocalDataPurge.PurgeReport(false, true, true, true, java.util.Arrays.asList("dafanSQLite.db")).complete());
        assertFalse(new LocalDataPurge.PurgeReport(true, false, true, true, java.util.Arrays.asList("uploads")).complete());
        assertFalse(new LocalDataPurge.PurgeReport(true, true, false, true, java.util.Arrays.asList("uploads-restore")).complete());
        assertFalse(new LocalDataPurge.PurgeReport(true, true, true, false, java.util.Arrays.asList("safety-backups")).complete());
    }

    @Test
    public void purgesNonEmptyTargetsUnderAnAncestorPathAlias() throws IOException {
        // Simulates Android's /data/user/0 → /data/data ancestor alias: the purge roots are
        // reached through an aliased ancestor, which must not disable child traversal.
        File realRootData = folder.newFolder("real-root");
        File aliasedRoot = createAncestorAlias(realRootData);
        assertLiveAlias(aliasedRoot);
        File aliasFiles = new File(aliasedRoot, "files");
        File aliasDatabases = new File(aliasedRoot, "databases");

        LocalDataPurge purge = new LocalDataPurge(aliasDatabases, aliasFiles);
        write(new File(aliasFiles, "uploads/main/a.webp"), "main");
        write(new File(aliasFiles, "uploads/deep/nested/b.webp"), "nested");
        write(new File(aliasFiles, "uploads-restore/b.webp"), "restore");
        write(new File(aliasFiles, "safety-backups/c.zip"), "zip");
        write(new File(aliasDatabases, "dafanSQLite.db"), "db");
        write(new File(aliasDatabases, "dafanSQLite.db-wal"), "wal");
        write(new File(aliasDatabases, "dafanSQLite.db-shm"), "shm");

        LocalDataPurge.PurgeReport report = purge.run();

        assertTrue(report.complete());
        assertTrue(report.failed().isEmpty());
        assertFalse(new File(aliasFiles, "uploads").exists());
        assertFalse(new File(aliasFiles, "uploads-restore").exists());
        assertFalse(new File(aliasFiles, "safety-backups").exists());
        assertFalse(new File(aliasDatabases, "dafanSQLite.db").exists());
        assertFalse(new File(aliasDatabases, "dafanSQLite.db-wal").exists());
        assertFalse(new File(aliasDatabases, "dafanSQLite.db-shm").exists());
        // The same targets must be gone when reached through the real path too, proving the
        // contents were deleted rather than only the alias entry.
        assertFalse(new File(realRootData, "files/uploads").exists());
        assertFalse(new File(realRootData, "files/uploads-restore").exists());
        assertFalse(new File(realRootData, "files/safety-backups").exists());
        assertFalse(new File(realRootData, "databases/dafanSQLite.db").exists());
    }

    @Test
    public void neverTraversesIntoExternalDirectoriesBehindRealLinks() throws IOException {
        // An entry that is itself a real link to a directory outside the purge roots must be
        // removed as an entry but never followed, so the linked external content survives.
        File outsideDir = folder.newFolder("outside");
        File secret = new File(outsideDir, "secret.txt");
        write(secret, "keep");

        File uploadsLink = new File(filesDir, "uploads");
        File restoreLink = new File(filesDir, "uploads-restore");
        boolean linked;
        try {
            Files.createSymbolicLink(uploadsLink.toPath(), outsideDir.toPath());
            Files.createSymbolicLink(restoreLink.toPath(), outsideDir.toPath());
            linked = true;
        } catch (UnsupportedOperationException | IOException | SecurityException ex) {
            // Windows without SeCreateSymbolicLinkPrivilege (no admin, no developer mode) and
            // without the Windows 11 sudo path cannot create a real link. An NTFS junction is
            // NOT a substitute: probing on this host shows File.getCanonicalPath() keeps the
            // junction path, so the JVM reports it as an ordinary directory and the link guard
            // would never be exercised. The Linux CI runner executes this case for real; on a
            // Windows host the equivalent guard is covered by the on-device run (a real symlink
            // is created in the emulator's app-private tree with root) recorded in the M5-1
            // evidence. Skipping here is explicit, not a silent pass of the guard.
            System.out.println(
                "Skipping real-link no-traversal case on this host: " + ex.getMessage());
            org.junit.Assume.assumeTrue(
                "Real symbolic links are unavailable on this host", false);
            return;
        }
        // Precondition: the JVM must actually see the links as links (canonical != absolute).
        assertTrue("uploads link must be seen as a real link by the JVM",
            !uploadsLink.getCanonicalPath().equals(uploadsLink.getAbsolutePath()));

        LocalDataPurge.PurgeReport report = purge.run();

        assertFalse(Files.exists(uploadsLink.toPath(), LinkOption.NOFOLLOW_LINKS));
        assertFalse(Files.exists(restoreLink.toPath(), LinkOption.NOFOLLOW_LINKS));
        assertTrue("external content behind the link must never be traversed", secret.isFile());
    }
}
