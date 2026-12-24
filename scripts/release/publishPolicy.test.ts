import { expect, test } from "bun:test";

interface PublishStep {
  id?: string;
  name?: string;
  if?: string;
  run?: string;
}

for (const name of ["client-sdk", "windowing"]) {
  test(`${name} waits for CI, then plans with the pinned tool before its guarded publish`, async () => {
    const root = `${import.meta.dir}/../..`;
    const workflow = Bun.YAML.parse(
      await Bun.file(`${root}/.github/workflows/${name}-publish.yml`).text(),
    ) as {
      jobs: {
        ci: {
          if: string;
          outputs: Record<string, string>;
          permissions: Record<string, string>;
          steps: PublishStep[];
        };
        publish: {
          if: string;
          needs: string;
          environment: string;
          permissions: Record<string, string>;
          steps: PublishStep[];
        };
      };
    };
    const { ci, publish } = workflow.jobs;
    // Nothing reaches npm before CI passes on the commit being published.
    expect(publish.needs).toBe("ci");
    expect(ci.if).toBe("github.ref == 'refs/heads/main'");
    expect(ci.permissions).toEqual({ actions: "read", contents: "read" });
    expect(ci.steps.at(-1)?.run).toBe(
      'sh scripts/release/waitForCi.sh "$GITHUB_SHA"',
    );
    // It is not waited for only if the publish job does not run either.
    expect(ci.steps.at(-1)?.if).toBe(
      "steps.version.outputs.release != 'false'",
    );
    expect(publish.if).toBe(
      "github.ref == 'refs/heads/main' && needs.ci.outputs.release == 'true'",
    );
    expect(ci.outputs.release).toContain(" steps.version.outputs.release ");
    expect(ci.steps.find((step) => step.id === "version")?.run).toBe(
      `sh scripts/release/findNewVersion.sh packages/${name}/package.json >> "$GITHUB_OUTPUT"`,
    );
    expect(publish.environment).toBe("npm");
    expect(publish.permissions["id-token"]).toBe("write");
    const install = publish.steps.findIndex(
      (step) => step.name === "Install dependencies",
    );
    const plan = publish.steps.findIndex(
      (step) => step.name === "Decide whether to publish",
    );
    const upload = publish.steps.findIndex(
      (step) => step.name === "Publish to npm",
    );
    expect(install).toBeGreaterThanOrEqual(0);
    expect(install).toBeLessThan(plan);
    expect(publish.steps[install]?.if).toBeUndefined();
    expect(publish.steps[install]?.run).toBe(
      "sh scripts/lib/installDependencies.sh",
    );
    expect(publish.steps[plan]?.run).toBe(
      `bun run agent-tool release plan packages/${name}/package.json --allow-private-source --github-output`,
    );
    expect(upload).toBeGreaterThan(plan);
    expect(publish.steps[upload]?.if).toBe(
      "steps.decide.outputs.publish == 'true'",
    );
    expect(publish.steps[upload]?.run).toBe(
      `bash scripts/release/publishNpmPackage.sh ${name}`,
    );
    if (name === "client-sdk") {
      const smoke = publish.steps.findIndex(
        (step) => step.name === "Smoke test the package",
      );
      expect(smoke).toBeGreaterThan(plan);
      expect(smoke).toBeLessThan(upload);
      expect(publish.steps[smoke]?.if).toBe(
        "steps.decide.outputs.publish == 'true'",
      );
    }
  });
}
