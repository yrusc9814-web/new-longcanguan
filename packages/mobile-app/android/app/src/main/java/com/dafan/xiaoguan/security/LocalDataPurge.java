package com.dafan.xiaoguan.security;

import java.io.File;
import java.util.ArrayList;
import java.util.List;

/**
 * Physical erasure of the app's local business data, limited to fixed private directories.
 *
 * <p>Two roots are supplied once by {@link SecurityRuntime} from {@code Context} (the SQLite database
 * directory and {@code FilesDir}); the bridge method takes no path argument at all, so the WebView
 * can never point this class at another location. Only these names are ever touched:</p>
 * <ul>
 *     <li>{@code dafanSQLite.db} plus its {@code -wal}/{@code -shm}/{@code -journal} siblings</li>
 *     <li>{@code uploads/}, {@code uploads-restore/} and {@code safety-backups/} trees</li>
 * </ul>
 *
 * <p>Deletion runs twice and is then verified, which closes the window where a request that passed
 * the gate check just before the wipe marker landed could re-create a file. The result reports what
 * is confirmed <em>absent</em>: any surviving artifact makes {@code complete} false so the caller
 * keeps the device locked and retries.</p>
 */
public final class LocalDataPurge {

    /** Base file name produced by {@code @capacitor-community/sqlite} for database name "dafan". */
    public static final String DATABASE_FILE = "dafanSQLite.db";

    private static final String[] DATABASE_SUFFIXES = {"", "-wal", "-shm", "-journal"};
    private static final String UPLOADS = "uploads";
    private static final String UPLOADS_RESTORE = "uploads-restore";
    private static final String SAFETY_BACKUPS = SafetyBackupStore.DIRECTORY;

    private final File databaseDirectory;
    private final File filesDirectory;

    public LocalDataPurge(File databaseDirectory, File filesDirectory) {
        this.databaseDirectory = databaseDirectory;
        this.filesDirectory = filesDirectory;
    }

    /** Runs the erasure and returns the verified outcome. Never throws for a partially deleted tree. */
    public PurgeReport run() {
        // A leftover journal or stale tree can be re-created by a racing write; two passes plus a
        // final verification make the outcome trustworthy instead of optimistic.
        deleteTargets();
        deleteTargets();

        List<String> failed = new ArrayList<>();
        boolean databaseRemoved = true;
        for (String suffix : DATABASE_SUFFIXES) {
            File file = new File(databaseDirectory, DATABASE_FILE + suffix);
            if (file.exists()) {
                databaseRemoved = false;
                failed.add(DATABASE_FILE + suffix);
            }
        }
        boolean uploadsRemoved = !new File(filesDirectory, UPLOADS).exists();
        if (!uploadsRemoved) failed.add(UPLOADS);
        boolean restoreRemoved = !new File(filesDirectory, UPLOADS_RESTORE).exists();
        if (!restoreRemoved) failed.add(UPLOADS_RESTORE);
        boolean safetyBackupsRemoved = !new File(filesDirectory, SAFETY_BACKUPS).exists();
        if (!safetyBackupsRemoved) failed.add(SAFETY_BACKUPS);

        return new PurgeReport(
            databaseRemoved,
            uploadsRemoved,
            restoreRemoved,
            safetyBackupsRemoved,
            failed
        );
    }

    private void deleteTargets() {
        for (String suffix : DATABASE_SUFFIXES) {
            File file = new File(databaseDirectory, DATABASE_FILE + suffix);
            if (file.isDirectory()) deleteTree(file);
            else if (file.exists()) {
                // Best effort: the verification pass decides whether the wipe is complete.
                file.delete();
            }
        }
        deleteTree(new File(filesDirectory, UPLOADS));
        deleteTree(new File(filesDirectory, UPLOADS_RESTORE));
        deleteTree(new File(filesDirectory, SAFETY_BACKUPS));
    }

    /** Clears Chromium's private profile before Android instantiates a WebView. */
    public static boolean purgeWebViewProfile(File dataDirectory, File cacheDirectory) {
        File profile = new File(dataDirectory, "app_webview");
        File cache = new File(cacheDirectory, "WebView");
        deleteTree(profile);
        deleteTree(cache);
        return !profile.exists() && !cache.exists();
    }

    private static void deleteTree(File entry) {
        if (entry == null || !entry.exists()) return;
        File[] children = isSymlink(entry) ? null : entry.listFiles();
        if (children != null) {
            for (File child : children) {
                if (child.isDirectory() && !isSymlink(child)) deleteTree(child);
                else if (!child.delete()) {
                    // Best effort; the verification pass reports what survived.
                }
            }
        }
        entry.delete();
    }

    /**
     * Detects whether a path is a real link pointing outside its parent.
     *
     * <p>The comparison normalizes the path against the canonical parent only, so an ancestor
     * alias such as Android's {@code /data/user/0 → /data/data} does not make every ordinary
     * directory look like a link; a genuine link to an external location is still detected.</p>
     */
    private static boolean isSymlink(File file) {
        try {
            File fileInCanonicalParent = file.getParentFile() == null
                ? file
                : new File(file.getParentFile().getCanonicalFile(), file.getName());
            return !fileInCanonicalParent.getCanonicalFile().equals(fileInCanonicalParent.getAbsoluteFile());
        } catch (Exception ex) {
            // Unknown paths are treated as links, so they are deleted but never traversed.
            return true;
        }
    }

    /** Immutable, verified outcome of one erasure attempt. */
    public static final class PurgeReport {
        private final boolean databaseRemoved;
        private final boolean uploadsRemoved;
        private final boolean restoreRemoved;
        private final boolean safetyBackupsRemoved;
        private final List<String> failed;

        PurgeReport(
            boolean databaseRemoved,
            boolean uploadsRemoved,
            boolean restoreRemoved,
            boolean safetyBackupsRemoved,
            List<String> failed
        ) {
            this.databaseRemoved = databaseRemoved;
            this.uploadsRemoved = uploadsRemoved;
            this.restoreRemoved = restoreRemoved;
            this.safetyBackupsRemoved = safetyBackupsRemoved;
            this.failed = new ArrayList<>(failed);
        }

        public boolean complete() {
            return databaseRemoved && uploadsRemoved && restoreRemoved && safetyBackupsRemoved;
        }

        public boolean databaseRemoved() {
            return databaseRemoved;
        }

        public boolean uploadsRemoved() {
            return uploadsRemoved;
        }

        public boolean restoreRemoved() {
            return restoreRemoved;
        }

        public boolean safetyBackupsRemoved() {
            return safetyBackupsRemoved;
        }

        public List<String> failed() {
            return new ArrayList<>(failed);
        }
    }
}
