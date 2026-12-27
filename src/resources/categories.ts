// The first three levels of the category tree in the pages of www.vinted.co.uk
// (December 2026). The ids are the same on every Vinted site.
import categories from "./categories.json";

export const categoriesResource = {
  uri: "vinted://categories",
  name: "Vinted Categories",
  description: "Main Vinted category tree with IDs for search filtering",
  mimeType: "application/json"
};

export const CATEGORY_ID_DESCRIPTION =
  `Vinted category ID: ${categories.map(({ id, name }) => `${id} ${name}`).join(", ")}. ` +
  "The vinted://categories resource lists their subcategories.";

export function getCategoriesData(): string {
  return JSON.stringify(categories);
}
