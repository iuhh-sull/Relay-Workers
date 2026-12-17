// Prior workbench releases stored a site ID and URL but no gateway product.
// Only infer the product from a distinct name, never from a port or model.
export function magpieName(id:string){
 return /^(?:magpie|magpie[-_](?:local|gateway)|(?:local|gateway)[-_]magpie)$/.test(id);
}
