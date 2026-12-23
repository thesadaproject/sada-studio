/** electron-vite copies the file next to the bundle; the import is its path. */
declare module "*?asset" {
  const path: string;
  export default path;
}
