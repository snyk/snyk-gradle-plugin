import * as path from 'path';

import { fixtureDir } from '../common';
import { inspect } from '../../lib';

// Edge case: components without an artifact of their own that still bring in
// jars: Kotlin Multiplatform root modules, POM-only aggregators, relocated
// modules, projects without a jar and platforms that allow dependencies.
// They get no node, but their dependencies must attach to their parent.

const [major = 0, minor = 0] = (process.env.GRADLE_VERSION || '')
  .split('.')
  .map((part) => parseInt(part) || 0);
const hasJavaPlatform = major > 5 || (major === 5 && minor >= 2);

describe('components without artifacts', () => {
  let parentsOf: (name: string) => string[];
  let names: string[];

  beforeAll(async () => {
    const result = await inspect(
      '.',
      path.join(fixtureDir('components-without-artifacts'), 'build.gradle'),
      { args: ['-Pconfiguration=^runtimeClasspath$'] },
    );
    const depGraph = result.dependencyGraph!;
    names = depGraph.getDepPkgs().map((p) => p.name);
    parentsOf = (name) => {
      const pkg = depGraph.getDepPkgs().find((p) => p.name === name)!;
      const parents = depGraph
        .pkgPathsToRoot(pkg)
        .map((pkgPath) => pkgPath[1].name);
      return Array.from(new Set(parents)).sort();
    };
  }, 180_000);

  it.each([
    ['Kotlin Multiplatform root module', 'com.squareup.okio:okio-jvm'],
    ['POM-only aggregator', 'org.apache.groovy:groovy-json'],
    ['relocated module', 'com.mysql:mysql-connector-j'],
    ['project without a jar', 'commons-io:commons-io'],
  ])('keeps the dependencies of a %s', (_, name) => {
    expect(names).toContain(name);
  });

  it('attaches the dependencies to every parent, not only the first', () => {
    expect(parentsOf('com.mysql:mysql-connector-j')).toEqual([
      'demo:first',
      'demo:second',
    ]);
  });

  if (hasJavaPlatform) {
    it('keeps the dependencies of a platform but not its constraints', () => {
      expect(names).toContain('org.slf4j:slf4j-api');
      expect(parentsOf('com.google.protobuf:protobuf-java')).toEqual([
        'com.mysql:mysql-connector-j',
      ]);
    });
  }
});
