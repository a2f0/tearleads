import {
  allPackageSourceRoots,
  deploymentTargetSourceRoots,
  type ForbiddenRules,
  forbidRule,
  packageSourceRoot,
  testFilePattern,
} from "./dependencySourceRoots";
import { workspaceRegistry } from "./workspaceRegistry";

const deploymentTargetIsolationComment =
  "Deployment targets should stay independently launchable and must not import one another.";

const deploymentTargets = workspaceRegistry.filter(
  (workspace) => workspace.role === "deployment-target",
);

const deploymentTargetIsolationRules: ForbiddenRules = deploymentTargets.map(
  (deploymentTarget) =>
    forbidRule(
      `${deploymentTarget.directory}-does-not-import-other-deployment-targets`,
      {
        path: packageSourceRoot[deploymentTarget.key],
        pathNot: testFilePattern.source,
      },
      {
        path: deploymentTargets
          .filter((candidate) => candidate.key !== deploymentTarget.key)
          .map((candidate) => packageSourceRoot[candidate.key]),
      },
      deploymentTargetIsolationComment,
    ),
);

export const dependencyCruiserDeploymentRules: ForbiddenRules = [
  forbidRule(
    "deployment-targets-are-not-reusable-libraries",
    {
      path: allPackageSourceRoots.filter(
        (root) => !deploymentTargetSourceRoots.includes(root),
      ),
      pathNot: testFilePattern.source,
    },
    { path: deploymentTargetSourceRoots },
    "Deployment target packages should consume shared packages and app facades, not become dependencies of reusable source packages.",
  ),
  ...deploymentTargetIsolationRules,
];
