export const storageV2Keys = {
  all: ["storageV2"],
  config: ["storageV2", "config"],
  cluster: ["storageV2", "cluster"],
  nodes: ["storageV2", "nodes"],
  jobs: (params) => ["storageV2", "jobs", params],
  list: (params) => ["storageV2", "list", params],
  detail: (fileId) => ["storageV2", "detail", fileId],
  chunks: (fileId, params) => ["storageV2", "chunks", fileId, params],
};
