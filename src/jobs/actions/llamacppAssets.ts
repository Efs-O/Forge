import { assetMatches } from '../checks/github';

/** A release asset as the action sees it (name + digest + download URL). */
export interface ReleaseAsset {
  name: string;
  digest: string;
  downloadUrl: string;
}

/** Select the main build by `asset_pattern`, preferring the highest CUDA version, then its paired cudart.
 * Fail on no match or missing cudart so a broken build is never installed.
 */
export function pickAssets(
  release: { tag: string; assets: ReleaseAsset[] },
  tag: string,
  assetPattern: string,
): ReleaseAsset[] {
  const main = pickMain(release, tag, assetPattern);
  const cudart = pickCudart(release, tag, main.name);
  return [main, cudart];
}

/** The main build asset: the best `llama-<tag>-` asset matching the pattern. */
function pickMain(
  release: { tag: string; assets: ReleaseAsset[] },
  tag: string,
  assetPattern: string,
): ReleaseAsset {
  const candidates = release.assets.filter(
    (a) => a.name.startsWith(`llama-${tag}-`) && assetMatches(a.name, assetPattern),
  );
  if (candidates.length === 0) {
    throw new Error(
      `Forge: asset_pattern "${assetPattern}" matches no main asset in release ${tag} — ` +
        'the check and the action are watching different builds; fix the job',
    );
  }
  const main = candidates.reduce((best, a) =>
    cudaVersionOf(a.name) > cudaVersionOf(best.name) ? a : best,
  );
  if (!main.digest) {
    throw new Error(
      `Forge: main asset ${main.name} has no digest; refusing to install an unverifiable build`,
    );
  }
  return main;
}

/**
 * The cudart zip for a picked main build. Tries both upstream shapes, keyed
 * off the main asset's suffix (everything after `llama-<tag>-`, e.g.
 * `bin-win-cuda-13.4-x64.zip`):
 * `cudart-llama-<tag>-<suffix>` (older) and `cudart-llama-<suffix>` (current).
 */
function pickCudart(
  release: { tag: string; assets: ReleaseAsset[] },
  tag: string,
  mainName: string,
): ReleaseAsset {
  const suffix = mainName.slice(`llama-${tag}-`.length);
  const candidates = release.assets.filter(
    (a) => a.name === `cudart-llama-${tag}-${suffix}` || a.name === `cudart-llama-${suffix}`,
  );
  if (candidates.length === 0) {
    throw new Error(
      `Forge: release ${tag} is missing the cudart zip for ${mainName} ` +
        `(looked for cudart-llama-${tag}-${suffix} and cudart-llama-${suffix}); refusing a partial build`,
    );
  }
  return candidates.reduce((best, a) =>
    cudaVersionOf(a.name) > cudaVersionOf(best.name) ? a : best,
  );
}

/**
 * The CUDA version in an asset name (`-cuda-13.4-` → 13.4), or -1 for a
 * non-CUDA build. Numeric per component, so 13.4 > 12.4 (a string compare
 * would rank 9.x above 10.x).
 */
function cudaVersionOf(name: string): number {
  const m = /-cuda-(\d+)\.(\d+)(?:-|$)/.exec(name);
  if (!m) return -1;
  return Number(m[1]) * 100 + Number(m[2]);
}
