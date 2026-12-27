import { $ } from "bun";
import { version, minAppVersion } from "../manifest.json";
import versions from "../versions.json";
import pkg from "../package.json";

const repo = "markovpavel32/cortex-sync";
if (!/^\d+\.\d+\.\d+$/.test(version) || pkg.version !== version ||
    Reflect.get(versions, version) !== minAppVersion) throw Error("Inconsistent release version");
const clean = async () => {
    if ((await $`git status --porcelain`.text()).trim()) throw Error("Commit the release files first");
};
await clean();
await $`bun run typecheck`;
await $`bun run build`;
await clean();
const sha = (await $`git rev-parse HEAD`.text()).trim();
await $`git -c credential.helper= -c "credential.helper=!gh auth git-credential" push https://github.com/${repo}.git ${sha}:refs/heads/main`;
await $`gh release create ${version} main.js manifest.json styles.css --repo ${repo} --target ${sha} --title ${"Cortex Sync "+version} --notes ${"Install via BRAT: https://github.com/"+repo+"#readme"}`;
