// Images imported from TypeScript are bundled as hashed files under assets/; the import is their URL.
declare module "*.webp" {
  const url: string;
  export default url;
}
