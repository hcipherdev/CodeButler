export type UpdateDownloadProgress =
  | { phase: "downloading"; receivedBytes: number; totalBytes?: number }
  | { phase: "verifying" };
