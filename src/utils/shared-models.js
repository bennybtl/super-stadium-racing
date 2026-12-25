import { SceneLoader } from "@babylonjs/core";

const cache = new WeakMap(); // scene → Map(url → Promise<Mesh[]>)

/**
 * Load a model once per scene, however many trucks use it. Resolves to hidden
 * source meshes: clone them (cloneSharedModel) rather than showing or styling
 * them. Clones share the source's geometry, so they cost no parsing or GPU upload.
 */
export function loadSharedModel(scene, url) {
  if (!cache.has(scene)) cache.set(scene, new Map());
  const models = cache.get(scene);
  if (!models.has(url)) {
    const slash = url.lastIndexOf("/") + 1;
    const loading = SceneLoader.ImportMeshAsync("", url.slice(0, slash), url.slice(slash), scene).then(({ meshes }) => {
      for (const mesh of meshes) mesh.setEnabled(false);
      return meshes;
    });
    models.set(url, loading);
    // A failed load is forgotten, so the next truck tries again.
    loading.catch(() => models.delete(url));
  }
  return models.get(url);
}

/** Visible copies of a shared model's meshes that have geometry, keeping their names. */
export async function cloneSharedModel(scene, url, parent) {
  const sources = (await loadSharedModel(scene, url)).filter((m) => m.getTotalVertices?.() > 0);
  if (!sources.length) throw new Error("OBJ loaded no visual meshes");
  return sources.map((source) => {
    const mesh = source.clone(source.name, parent, true);
    mesh.setEnabled(true);
    return mesh;
  });
}
