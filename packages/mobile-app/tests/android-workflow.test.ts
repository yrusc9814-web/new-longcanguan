import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
const nvmrcPath = resolve(repoRoot, '.nvmrc');
const workflowPath = resolve(repoRoot, '.github', 'workflows', 'android-apk.yml');

const nvmrcContent = readFileSync(nvmrcPath, 'utf8');
const workflowText = readFileSync(workflowPath, 'utf8');

interface WorkflowFile {
  name?: unknown;
  on?: unknown;
  permissions?: unknown;
  concurrency?: unknown;
  jobs?: Record<string, unknown>;
}

interface JobLike {
  'runs-on'?: unknown;
  'timeout-minutes'?: unknown;
  env?: Record<string, unknown>;
  steps?: Array<Record<string, unknown>>;
}

interface StepLike {
  uses?: unknown;
  with?: Record<string, unknown>;
  run?: unknown;
  working_directory?: unknown;
  'working-directory'?: unknown;
  if?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseWorkflowYaml(): WorkflowFile | null {
  try {
    const require = createRequire(import.meta.url);
    const jsYaml = require('js-yaml') as {
      load: (text: string) => unknown;
    };
    const parsed: unknown = jsYaml.load(workflowText);
    return isRecord(parsed) ? (parsed as WorkflowFile) : null;
  } catch {
    return null;
  }
}

function firstStepUsing(steps: Array<Record<string, unknown>>, uses: string): StepLike | undefined {
  const found = steps.find((step) => typeof step.uses === 'string' && step.uses.startsWith(uses));
  return found ? (found as StepLike) : undefined;
}

function stepRunText(steps: Array<Record<string, unknown>>): string {
  return steps.map((step) => (typeof step.run === 'string' ? step.run : '')).join('\n');
}

describe('android APK workflow contract', () => {
  it('nvmrc pins exact node version 24.22.2 with a single trailing newline', () => {
    expect(nvmrcContent).toBe('24.22.2\n');
  });

  it('workflow declares the expected name and triggers', () => {
    expect(workflowText).toContain('name: Android APK');
    expect(workflowText).toContain('pull_request:');
    expect(workflowText).toContain('workflow_dispatch:');
    expect(workflowText).toContain('branches:');
    expect(workflowText).toContain('- main');
  });

  it('workflow uses nvmrc node version and npm cache', () => {
    expect(workflowText).toContain('node-version-file: .nvmrc');
    expect(workflowText).toContain('cache: npm');
    expect(workflowText).toContain('actions/setup-node@v4');
  });

  it('workflow uses temurin java 21 with gradle cache', () => {
    expect(workflowText).toContain("java-version: '21'");
    expect(workflowText).toContain('distribution: temurin');
    expect(workflowText).toContain('cache: gradle');
    expect(workflowText).toContain('actions/setup-java@v4');
  });

  it('workflow configures the Android SDK', () => {
    expect(workflowText).toContain('setup-android');
  });

  it('workflow runs the full root quality pipeline', () => {
    expect(workflowText).toContain('npm ci');
    expect(workflowText).toContain('npm run lint');
    expect(workflowText).toContain('npm run format:check');
    expect(workflowText).toContain('npm run typecheck');
    expect(workflowText).toContain('npm test');
    expect(workflowText).toContain('npm run build');
  });

  it('workflow syncs capacitor android project', () => {
    expect(workflowText).toContain('npx cap sync android');
    expect(workflowText).toContain('working-directory: packages/mobile-app');
  });

  it('workflow runs gradle debug unit tests and assembleDebug', () => {
    expect(workflowText).toContain('chmod +x gradlew');
    expect(workflowText).toContain('./gradlew testDebugUnitTest assembleDebug');
    expect(workflowText).toContain('working-directory: packages/mobile-app/android');
  });

  it('workflow runs assembleRelease for signing', () => {
    expect(workflowText).toContain('./gradlew assembleRelease');
  });

  it('workflow maps the four signing secrets as job env', () => {
    expect(workflowText).toContain('${{ secrets.ANDROID_KEYSTORE_BASE64 }}');
    expect(workflowText).toContain('${{ secrets.ANDROID_KEYSTORE_PASSWORD }}');
    expect(workflowText).toContain('${{ secrets.ANDROID_KEY_ALIAS }}');
    expect(workflowText).toContain('${{ secrets.ANDROID_KEY_PASSWORD }}');
  });

  it('workflow decodes keystore into runner temp and exports keystore path', () => {
    expect(workflowText).toContain("if: env.ANDROID_KEYSTORE_BASE64 != ''");
    expect(workflowText).toContain('base64 -d');
    expect(workflowText).toContain('release.keystore');
    expect(workflowText).toContain('ANDROID_KEYSTORE_PATH=$RUNNER_TEMP/release.keystore');
    expect(workflowText).toContain('GITHUB_ENV');
  });

  it('workflow writes a summary with signing type, sha256, cert fingerprint and apk info', () => {
    expect(workflowText).toContain('GITHUB_STEP_SUMMARY');
    expect(workflowText).toContain('Release keystore (GitHub Secrets)');
    expect(workflowText).toContain('Debug keystore (test signing fallback)');
    expect(workflowText).toContain('sha256sum');
    expect(workflowText).toContain('keytool -printcert -jarfile');
    expect(workflowText).toContain('unavailable');
  });

  it('workflow uploads installable apk artifact with retention', () => {
    expect(workflowText).toContain('actions/upload-artifact@v4');
    expect(workflowText).toContain('if-no-files-found: error');
    expect(workflowText).toContain('retention-days: 14');
    expect(workflowText).toMatch(/name: \$\{\{ env\.ARTIFACT_NAME \}\}/);
  });

  it('workflow sets least-privilege permissions and concurrency', () => {
    expect(workflowText).toContain('permissions:');
    expect(workflowText).toContain('contents: read');
    expect(workflowText).toContain('concurrency:');
    expect(workflowText).toContain('cancel-in-progress: true');
    expect(workflowText).toMatch(/group:.*github\.ref/);
    expect(workflowText).toContain('timeout-minutes: 45');
    expect(workflowText).toContain('runs-on: ubuntu-latest');
  });

  it('workflow contains no hardcoded key material or plaintext secret values', () => {
    expect(workflowText).not.toContain('BEGIN PRIVATE KEY');
    expect(workflowText).not.toMatch(/ANDROID_KEYSTORE_PASSWORD:\s*[^$\s]/);
    expect(workflowText).not.toMatch(/ANDROID_KEY_PASSWORD:\s*[^$\s]/);
  });

  describe('parsed yaml structure', () => {
    const parsed = parseWorkflowYaml();

    it('parses as valid yaml with an android-apk job', () => {
      expect(parsed).not.toBeNull();
      expect(parsed?.name).toBe('Android APK');
      expect(parsed?.jobs).toBeDefined();
      expect(Object.keys(parsed?.jobs ?? {})).toContain('android-apk');
    });

    it('android-apk job has expected runs-on, timeout and secrets env', () => {
      const job = parsed?.jobs?.['android-apk'];
      expect(job).toBeDefined();
      const jobLike = job as unknown as JobLike;
      expect(jobLike['runs-on']).toBe('ubuntu-latest');
      expect(jobLike['timeout-minutes']).toBe(45);
      expect(jobLike.env).toBeDefined();
      const env = jobLike.env ?? {};
      expect(Object.keys(env)).toEqual(
        expect.arrayContaining([
          'ANDROID_KEYSTORE_BASE64',
          'ANDROID_KEYSTORE_PASSWORD',
          'ANDROID_KEY_ALIAS',
          'ANDROID_KEY_PASSWORD',
        ]),
      );
    });

    it('android-apk job steps cover the required pipeline in order', () => {
      const job = (parsed?.jobs?.['android-apk'] ?? {}) as unknown as JobLike;
      const steps = job.steps ?? [];
      expect(steps.length).toBeGreaterThan(10);

      const checkout = firstStepUsing(steps, 'actions/checkout@v4');
      expect(checkout).toBeDefined();
      const setupNode = firstStepUsing(steps, 'actions/setup-node@v4');
      expect(setupNode?.with?.['node-version-file']).toBe('.nvmrc');
      const setupJava = firstStepUsing(steps, 'actions/setup-java@v4');
      expect(setupJava?.with?.['java-version']).toBe('21');
      expect(setupJava?.with?.['distribution']).toBe('temurin');
      const sdkStep = firstStepUsing(steps, 'android-actions/setup-android@v3');
      expect(sdkStep).toBeDefined();
      const upload = firstStepUsing(steps, 'actions/upload-artifact@v4');
      expect(upload).toBeDefined();

      const runs = stepRunText(steps);
      const ordered = [
        'npm ci',
        'npm run lint',
        'npm run format:check',
        'npm run typecheck',
        'npm test',
        'npm run build',
        'npx cap sync android',
        'chmod +x gradlew',
        './gradlew testDebugUnitTest assembleDebug',
        './gradlew assembleRelease',
      ];
      let cursor = -1;
      for (const fragment of ordered) {
        const index = runs.indexOf(fragment, cursor + 1);
        expect(index, `expected step fragment in order: ${fragment}`).toBeGreaterThan(cursor);
        cursor = index;
      }
    });

    it('keystore decode and release build steps are gated on secret presence', () => {
      const job = (parsed?.jobs?.['android-apk'] ?? {}) as unknown as JobLike;
      const steps = job.steps ?? [];
      const decode = steps.find(
        (step) => typeof step.run === 'string' && (step.run as string).includes('base64 -d'),
      );
      expect(decode).toBeDefined();
      expect(decode?.if).toBe("env.ANDROID_KEYSTORE_BASE64 != ''");
      const release = steps.find(
        (step) => typeof step.run === 'string' && (step.run as string).includes('assembleRelease'),
      );
      expect(release).toBeDefined();
      expect(release?.if).toBe("env.ANDROID_KEYSTORE_BASE64 != ''");
    });

    it('removes the decoded keystore after uploading the artifact', () => {
      const job = (parsed?.jobs?.['android-apk'] ?? {}) as unknown as JobLike;
      const steps = job.steps ?? [];
      const cleanupIndex = steps.findIndex(
        (step) =>
          step.if === "always() && env.ANDROID_KEYSTORE_PATH != ''" &&
          typeof step.run === 'string' &&
          (step.run as string).includes('rm -f "$ANDROID_KEYSTORE_PATH"'),
      );
      expect(cleanupIndex).toBeGreaterThan(-1);
      const uploadIndex = steps.findIndex(
        (step) =>
          typeof step.uses === 'string' && step.uses.startsWith('actions/upload-artifact@v4'),
      );
      expect(uploadIndex).toBeGreaterThan(-1);
      expect(cleanupIndex).toBeGreaterThan(uploadIndex);
    });

    it('summary step writes to GITHUB_STEP_SUMMARY with signing type and fingerprint', () => {
      const job = (parsed?.jobs?.['android-apk'] ?? {}) as unknown as JobLike;
      const steps = job.steps ?? [];
      const summary = steps.find(
        (step) =>
          typeof step.run === 'string' && (step.run as string).includes('GITHUB_STEP_SUMMARY'),
      );
      expect(summary).toBeDefined();
      const run = (summary?.run as string) ?? '';
      expect(run).toContain('Release keystore (GitHub Secrets)');
      expect(run).toContain('Debug keystore (test signing fallback)');
      expect(run).toContain('sha256sum');
      expect(run).toContain('keytool -printcert -jarfile');
      expect(run).toContain('unavailable');
    });

    it('setup-android step pins explicit packages without the removed legacy tools package', () => {
      const job = (parsed?.jobs?.['android-apk'] ?? {}) as unknown as JobLike;
      const steps = job.steps ?? [];
      const sdkStep = firstStepUsing(steps, 'android-actions/setup-android@v3');
      expect(sdkStep).toBeDefined();
      const packages = sdkStep?.with?.['packages'];
      expect(typeof packages).toBe('string');
      const packagesText = packages as string;
      const tokens = packagesText.split(/\s+/);
      expect(tokens).toContain('platform-tools');
      expect(tokens).toContain('platforms;android-35');
      expect(tokens).toContain('build-tools;35.0.0');
      expect(tokens).not.toContain('tools');
    });

    it('summary step extracts cert fingerprint via apksigner first with keytool fallback', () => {
      const job = (parsed?.jobs?.['android-apk'] ?? {}) as unknown as JobLike;
      const steps = job.steps ?? [];
      const summary = steps.find(
        (step) =>
          typeof step.run === 'string' && (step.run as string).includes('GITHUB_STEP_SUMMARY'),
      );
      expect(summary).toBeDefined();
      const run = (summary?.run as string) ?? '';
      // 必须用解析出的绝对路径调用 apksigner，否则不在 PATH 时会静默回退到 keytool（v2/v3 签名取不到指纹）。
      expect(run).toContain('"$APKSIGNER" verify --print-certs');
      expect(run).not.toMatch(/(^|[^"$\w])apksigner verify --print-certs/m);
      expect(run).toContain('Signer #1 certificate SHA-256 digest');
      expect(run).toContain('keytool -printcert -jarfile');
      const apksignerIndex = run.indexOf('"$APKSIGNER" verify --print-certs');
      const keytoolIndex = run.indexOf('keytool -printcert -jarfile');
      expect(apksignerIndex).toBeGreaterThan(-1);
      expect(keytoolIndex).toBeGreaterThan(apksignerIndex);
    });
  });
});
