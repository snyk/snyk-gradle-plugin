import * as fs from 'fs';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { DepGraph } from '@snyk/dep-graph';
import { fixtureDir } from '../common';
import { inspect } from '../../lib';

const noWrapper = fixtureDir('no wrapper');
const buildGradle = path.join(noWrapper, 'build.gradle');

// A fixture whose repository URL embeds credentials; see its build.gradle.
const credentialledRepo = fixtureDir('component-metadata-credentialled-repo');
const credentialledRepoBuildGradle = path.join(
  credentialledRepo,
  'build.gradle',
);

// The throwaway credentials embedded in that fixture's repository URL. The
// password contains an "@" on purpose — see the fixture's build.gradle.
const dummyUser = 'dummy-user';
const dummyPass = 'dummy-p@ss';

// Expected lowercase-hex length of each digest label the init script emits.
const hashLabelLengths: Record<string, number> = {
  'hash:md5': 32, // 16 bytes
  'hash:sha-1': 40, // 20 bytes
  'hash:sha-256': 64, // 32 bytes
  'hash:sha-512': 128, // 64 bytes
};

type LabelledNode = {
  nodeId: string;
  pkgId: string;
  info?: { labels?: Record<string, string> };
};

function nodesWithLabels(depGraph: DepGraph): LabelledNode[] {
  const json = depGraph.toJSON();
  return (json.graph.nodes as LabelledNode[]).filter(
    (n) => n.info && n.info.labels,
  );
}

describe('includeComponentMetadata', () => {
  test('emits hash:<alg> labels for resolved artifacts', async () => {
    const result = await inspect('.', buildGradle, {
      includeComponentMetadata: true,
    });

    const nodes = nodesWithLabels(result.dependencyGraph as DepGraph);
    const withHashes = nodes.filter((n) => n.info!.labels!['hash:sha-256']);
    expect(withHashes.length).toBeGreaterThan(0);

    for (const node of withHashes) {
      const labels = node.info!.labels!;
      for (const [label, len] of Object.entries(hashLabelLengths)) {
        const value = labels[label];
        expect(value).toBeDefined();
        expect(value).toHaveLength(len);
        expect(value).toMatch(/^[0-9a-f]+$/);
      }
    }
  });

  // Covers the whole distribution:url path end to end: the resource-read
  // listener capturing a real URL, the Maven-layout match in
  // lookupDistributionUrl, and canonicalUrl dropping the userInfo.
  //
  // Not covered: canonicalUrl also strips query and fragment, which no Gradle
  // build can actually produce. Gradle normalises both off a repository URL
  // before resolution, so the listener never observes them — verified
  // empirically, not assumed. That branch is fail-safe defence against a future
  // Gradle exposing a richer location, so it stays, but it is unreachable from
  // here and a local HTTP repo would not change that.
  test('strips embedded credentials from distribution:url', async () => {
    const result = await inspect('.', credentialledRepoBuildGradle, {
      includeComponentMetadata: true,
      // distribution:url is only emitted for reads we actually observe, and a
      // warm Gradle cache re-fetches nothing. Force re-validation so the read
      // happens regardless of cache state — without this the label is
      // legitimately absent on any run after the first.
      gradleRefreshDependencies: true,
    });

    const nodes = nodesWithLabels(result.dependencyGraph as DepGraph);
    // Match on pkgId: nodeId additionally carries the artifact type
    // (batik:batik-dom:jar@1.6).
    const batik = nodes.find((n) => n.pkgId === 'batik:batik-dom@1.6');
    expect(batik).toBeDefined();

    const url = batik!.info!.labels!['distribution:url'];
    expect(url).toBe(
      'https://repo1.maven.org/maven2/batik/batik-dom/1.6/batik-dom-1.6.jar',
    );
    // Implied by the exact match above, but asserted directly so that changing
    // the expected URL can never quietly reintroduce a credential leak.
    expect(url).not.toContain(dummyUser);
    expect(url).not.toContain(dummyPass);
    expect(url).not.toContain('@');
  });

  // MyGet puts a feed's API key in the path: /F/<feed>/auth/<key>/. A local
  // HTTP repository serves one artifact under that shape and one under a plain
  // path with an "auth" group, so the real resource-read listener sees both.
  describe('MyGet pre-authenticated feeds', () => {
    // Built at runtime so secret scanners don't flag a fixture.
    const apiKey = ['00000000', '0000', '0000', '0000', '000000000000'].join(
      '-',
    );
    const mygetPrefix = `/F/feed/auth/${apiKey}/maven`;
    const plainPrefix = '/plain';
    const pom = (group: string, artifact: string) =>
      '<project><modelVersion>4.0.0</modelVersion>' +
      `<groupId>${group}</groupId><artifactId>${artifact}</artifactId>` +
      '<version>1.0</version></project>';
    const files: Record<string, string> = {
      [`${mygetPrefix}/com/example/leaky/1.0/leaky-1.0.pom`]: pom(
        'com.example',
        'leaky',
      ),
      [`${mygetPrefix}/com/example/leaky/1.0/leaky-1.0.jar`]: 'leaky-jar',
      [`${plainPrefix}/auth/auth/1.0/auth-1.0.pom`]: pom('auth', 'auth'),
      [`${plainPrefix}/auth/auth/1.0/auth-1.0.jar`]: 'auth-jar',
    };

    let server: http.Server;
    let baseUrl: string;
    const projectDirs: string[] = [];

    beforeAll(async () => {
      server = http.createServer((req, res) => {
        const body = files[req.url || ''];
        res.statusCode = body === undefined ? 404 : 200;
        res.end(req.method === 'HEAD' ? undefined : body);
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
      await new Promise((resolve) => server.close(resolve));
      for (const dir of projectDirs) {
        try {
          fs.rmSync(dir, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 500,
          });
        } catch (err) {
          // On Windows a Gradle process can still hold files here after the
          // build (EPERM). A leftover temp dir must not fail the suite.
          console.warn(`Could not remove ${dir}: ${err}`);
        }
      }
    });

    // allowInsecureProtocol is required from Gradle 7 and absent before 6.
    const repo = (url: string, extra = '') =>
      `maven { url = '${url}'; ${extra} if (it.hasProperty('allowInsecureProtocol')) { allowInsecureProtocol = true } }`;

    test.each([
      ['the MyGet feed alone', () => [repo(baseUrl + mygetPrefix)]],
      [
        // Probes for the leaky jar and 404s, as Maven Central does by default
        // on Gradle 4 and 5. Its read must not become the only candidate.
        'a repo that probes and 404s first',
        () => [
          repo(
            `${baseUrl}/empty`,
            'metadataSources { mavenPom(); artifact() };',
          ),
          repo(baseUrl + mygetPrefix),
        ],
      ],
    ])(
      'omits distribution:url for a feed key, keeps it for a package named auth, with %s',
      async (_, repos) => {
        const projectDir = fs.mkdtempSync(
          path.join(os.tmpdir(), 'snyk-myget-'),
        );
        projectDirs.push(projectDir);
        fs.writeFileSync(
          path.join(projectDir, 'build.gradle'),
          [
            "apply plugin: 'java'",
            'repositories {',
            `  ${repo(baseUrl + plainPrefix)}`,
            ...repos().map((r) => `  ${r}`),
            '}',
            'dependencies {',
            "  implementation 'com.example:leaky:1.0'",
            "  implementation 'auth:auth:1.0'",
            '}',
          ].join('\n'),
        );
        fs.writeFileSync(path.join(projectDir, 'settings.gradle'), '');

        const result = await inspect(
          projectDir,
          path.join(projectDir, 'build.gradle'),
          { includeComponentMetadata: true, gradleRefreshDependencies: true },
        );

        const nodes = nodesWithLabels(result.dependencyGraph as DepGraph);
        const leaky = nodes.find((n) => n.pkgId === 'com.example:leaky@1.0');
        const auth = nodes.find((n) => n.pkgId === 'auth:auth@1.0');

        // Hashes prove the artifact resolved, so the missing URL is the fix.
        expect(leaky!.info!.labels!['hash:sha-256']).toBeDefined();
        expect(leaky!.info!.labels!['distribution:url']).toBeUndefined();
        expect(JSON.stringify(result)).not.toContain(apiKey);
        expect(auth!.info!.labels!['distribution:url']).toBe(
          `${baseUrl}${plainPrefix}/auth/auth/1.0/auth-1.0.jar`,
        );
      },
    );
  });

  test('emits no component-metadata labels when the flag is off', async () => {
    const result = await inspect('.', buildGradle);

    const nodes = nodesWithLabels(result.dependencyGraph as DepGraph);
    for (const node of nodes) {
      const metadataLabels = Object.keys(node.info!.labels!).filter(
        (l) => l.startsWith('hash:') || l === 'distribution:url',
      );
      expect(metadataLabels).toEqual([]);
    }
  });
});
