import { readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';

/**
 * Static shell checks for the Android app shell (resources + manifest + gradle).
 * All paths are resolved relative to the mobile-app package root.
 */

const pkgRoot = join(__dirname, '..');
const resDir = join(pkgRoot, 'android', 'app', 'src', 'main', 'res');
const manifestPath = join(pkgRoot, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
const gradlePath = join(pkgRoot, 'android', 'app', 'build.gradle');

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Read PNG width/height from the IHDR chunk without dependencies. */
function pngSize(path: string): { width: number; height: number } {
  const buf = readFileSync(path);
  expect(buf.length).toBeGreaterThan(24);
  for (let i = 0; i < 8; i++) {
    expect(buf[i]).toBe(PNG_SIG[i]);
  }
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

describe('AndroidManifest hardening', () => {
  const manifest = readFileSync(manifestPath, 'utf8');

  it('keeps allowBackup=false and fullBackupContent=false', () => {
    expect(manifest).toContain('android:allowBackup="false"');
    expect(manifest).toContain('android:fullBackupContent="false"');
  });

  it('references dataExtractionRules', () => {
    expect(manifest).toContain('android:dataExtractionRules="@xml/data_extraction_rules"');
  });

  it('keeps portrait orientation and adds adjustResize', () => {
    expect(manifest).toContain('android:screenOrientation="portrait"');
    expect(manifest).toContain('android:windowSoftInputMode="adjustResize"');
  });

  it('declares notification, vibration and alarm permissions', () => {
    expect(manifest).toContain('android.permission.INTERNET');
    expect(manifest).toContain('android.permission.SCHEDULE_EXACT_ALARM');
    expect(manifest).toContain('android.permission.POST_NOTIFICATIONS');
    expect(manifest).toContain('android.permission.VIBRATE');
  });

  it('keeps the FileProvider', () => {
    expect(manifest).toContain('androidx.core.content.FileProvider');
    expect(manifest).toContain('@xml/file_paths');
  });
});

describe('data_extraction_rules.xml', () => {
  const path = join(resDir, 'xml', 'data_extraction_rules.xml');

  it('exists and is non-empty', () => {
    expect(existsSync(path)).toBe(true);
    expect(statSync(path).size).toBeGreaterThan(0);
  });

  it('excludes all domains for cloud-backup and device-transfer', () => {
    const xml = readFileSync(path, 'utf8');
    expect(xml).toContain('<cloud-backup>');
    expect(xml).toContain('<device-transfer>');
    for (const domain of ['root', 'file', 'database', 'sharedpref', 'external']) {
      expect(xml).toContain(`domain="${domain}"`);
    }
  });
});

describe('native alarm sound', () => {
  it('res/raw/timer_alarm.m4a is byte-identical to public asset', () => {
    const src = readFileSync(join(pkgRoot, 'public', 'assets', 'audio', 'timer_alarm.m4a'));
    const dst = readFileSync(join(resDir, 'raw', 'timer_alarm.m4a'));
    expect(dst.equals(src)).toBe(true);
  });
});

describe('launcher icon mipmaps', () => {
  const foregroundSizes: Record<string, [number, number]> = {
    mdpi: [108, 108],
    hdpi: [162, 162],
    xhdpi: [216, 216],
    xxhdpi: [324, 324],
    xxxhdpi: [432, 432],
  };
  const legacySizes: Record<string, [number, number]> = {
    mdpi: [48, 48],
    hdpi: [72, 72],
    xhdpi: [96, 96],
    xxhdpi: [144, 144],
    xxxhdpi: [192, 192],
  };

  it.each(Object.entries(foregroundSizes))(
    'ic_launcher_foreground %s is %ix%i and non-empty',
    (dpi, [w, h]) => {
      const p = join(resDir, `mipmap-${dpi}`, 'ic_launcher_foreground.png');
      expect(existsSync(p)).toBe(true);
      expect(statSync(p).size).toBeGreaterThan(0);
      expect(pngSize(p)).toEqual({ width: w, height: h });
    },
  );

  it.each(Object.entries(legacySizes))('ic_launcher %s is %ix%i and non-empty', (dpi, [w, h]) => {
    const p = join(resDir, `mipmap-${dpi}`, 'ic_launcher.png');
    expect(existsSync(p)).toBe(true);
    expect(statSync(p).size).toBeGreaterThan(0);
    expect(pngSize(p)).toEqual({ width: w, height: h });
  });

  it.each(Object.entries(legacySizes))(
    'ic_launcher_round %s is %ix%i and non-empty',
    (dpi, [w, h]) => {
      const p = join(resDir, `mipmap-${dpi}`, 'ic_launcher_round.png');
      expect(existsSync(p)).toBe(true);
      expect(statSync(p).size).toBeGreaterThan(0);
      expect(pngSize(p)).toEqual({ width: w, height: h });
    },
  );
});

describe('splash images', () => {
  // Sizes captured from the pre-existing splash.png files; replacements must match exactly.
  const splashSizes: Record<string, [number, number]> = {
    drawable: [480, 320],
    'drawable-land-mdpi': [480, 320],
    'drawable-land-hdpi': [800, 480],
    'drawable-land-xhdpi': [1280, 720],
    'drawable-land-xxhdpi': [1600, 960],
    'drawable-land-xxxhdpi': [1920, 1280],
    'drawable-port-mdpi': [320, 480],
    'drawable-port-hdpi': [480, 800],
    'drawable-port-xhdpi': [720, 1280],
    'drawable-port-xxhdpi': [960, 1600],
    'drawable-port-xxxhdpi': [1280, 1920],
  };

  it.each(Object.entries(splashSizes))('splash %s is %ix%i and non-empty', (dir, [w, h]) => {
    const p = join(resDir, dir, 'splash.png');
    expect(existsSync(p)).toBe(true);
    expect(statSync(p).size).toBeGreaterThan(0);
    expect(pngSize(p)).toEqual({ width: w, height: h });
  });
});

describe('brand colors and splash theme', () => {
  it('ic_launcher_background is v3 chef-bear deep moss green', () => {
    const xml = readFileSync(join(resDir, 'values', 'ic_launcher_background.xml'), 'utf8');
    expect(xml).toContain('#24503F');
  });

  it('colors.xml defines splash_background and theme colors', () => {
    const xml = readFileSync(join(resDir, 'values', 'colors.xml'), 'utf8');
    expect(xml).toContain('name="splash_background"');
    expect(xml).toContain('#FCFAF7');
    expect(xml).toContain('name="colorPrimary"');
  });

  it('styles.xml wires the Android 12+ splash screen', () => {
    const xml = readFileSync(join(resDir, 'values', 'styles.xml'), 'utf8');
    expect(xml).toContain('windowSplashScreenBackground');
    expect(xml).toContain('postSplashScreenTheme');
    expect(xml).toContain('@drawable/splash');
  });
});

describe('build.gradle env-based signing', () => {
  const gradle = readFileSync(gradlePath, 'utf8');

  it('reads all four keystore environment variables', () => {
    expect(gradle).toContain('ANDROID_KEYSTORE_PATH');
    expect(gradle).toContain('ANDROID_KEYSTORE_PASSWORD');
    expect(gradle).toContain('ANDROID_KEY_ALIAS');
    expect(gradle).toContain('ANDROID_KEY_PASSWORD');
  });

  it('defines signingConfigs.release and assigns it to buildTypes.release', () => {
    expect(gradle).toContain('signingConfigs');
    expect(gradle).toContain('signingConfig signingConfigs.release');
    expect(gradle).toContain('buildTypes');
  });

  it('has no hardcoded password strings', () => {
    expect(gradle).not.toMatch(/password\s*=\s*'[^']*'/);
    expect(gradle).not.toMatch(/password\s*=\s*"[^"]*"/);
  });
});
