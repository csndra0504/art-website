import { createClient } from "@sanity/client";
import { homedir } from "node:os";
import { readFileSync } from "node:fs";

// One-off: points each sticker product's own `image` at the sticker photo that
// add-stickers.mjs appended to its subject (key "sticker0"), so the cart's
// add-on tiles show the sticker rather than the artwork. Dry run by default.

const apply = process.argv.includes("--apply");
const { authToken } = JSON.parse(readFileSync(homedir() + "/.config/sanity/config.json", "utf8"));
const client = createClient({
  projectId: "p96btff4",
  dataset: "production",
  apiVersion: "2023-05-01",
  token: authToken,
  useCdn: false,
});

const products = await client.fetch(
  `*[_type == "product" && kind == "sticker" && !defined(image)]{
    _id, title,
    "photo": subject->images[_key == "sticker0"][0]
  }`
);

for (const p of products) {
  if (!p.photo) {
    console.log("skip (no sticker0 photo):", p._id);
    continue;
  }
  console.log(`${apply ? "SET" : "would set"}  ${p._id}`);
  if (apply) {
    await client
      .patch(p._id)
      .set({ image: { _type: "image", asset: p.photo.asset, alt: p.photo.alt } })
      .commit();
  }
}
if (!apply) console.log("\nDry run. Re-run with --apply to write.");
