/**
 * Which files a fix may change. Test, CI and Sonar settings are never allowed, even when an
 * allowed pattern would match them: the fix must not weaken what judges it.
 */

export const NEVER_ALLOWED: readonly string[] = [
  '.github/**',
  '.gitlab/**',
  '.gitlab-ci.yml',
  '.circleci/**',
  '.buildkite/**',
  '.travis.yml',
  'Jenkinsfile',
  'azure-pipelines*.yml',
  'bitbucket-pipelines.yml',
  '**/sonar-project.properties',
  '**/.sonarcloud.properties',
  '**/.sonarlint/**',
  '**/.sonar/**',
  '**/codecov.yml',
  '**/.nycrc*',
  '**/jest.config.*',
  '**/vitest.config.*',
  '**/playwright.config.*',
  'test/**',
  'tests/**',
  '**/test/**',
  '**/tests/**',
  '**/__tests__/**',
  '**/__mocks__/**',
  '**/__fixtures__/**',
  '**/*.test.*',
  '**/*.spec.*',
  '**/*_test.*',
  '**/*.snap',
];

export function globToRegExp(glob: string): RegExp {
  let source = '';
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob.charAt(i);
    if (char === '*' && glob.charAt(i + 1) === '*') {
      if (glob.charAt(i + 2) === '/') {
        source += '(?:.*/)?';
        i += 2;
      } else {
        source += '.*';
        i += 1;
      }
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`, 'i');
}

export function normalizePath(file: string): string {
  let text = file.replaceAll('\\', '/');
  while (text.startsWith('./')) text = text.slice(2);
  return text;
}

export interface PathViolation {
  path: string;
  reason: string;
}

export function pathViolations(changed: string[], allowed: string[]): PathViolation[] {
  const allow = allowed.map(globToRegExp);
  const deny = NEVER_ALLOWED.map(globToRegExp);
  const violations: PathViolation[] = [];
  for (const raw of changed) {
    const file = normalizePath(raw);
    if (file.startsWith('/') || file.split('/').includes('..')) {
      violations.push({ path: raw, reason: 'is outside the repository' });
    } else if (deny.some((pattern) => pattern.test(file))) {
      violations.push({ path: raw, reason: 'is a test, CI or Sonar file, which a fix may never change' });
    } else if (!allow.some((pattern) => pattern.test(file))) {
      violations.push({ path: raw, reason: 'is not in the allowed paths of the target file' });
    }
  }
  return violations;
}
