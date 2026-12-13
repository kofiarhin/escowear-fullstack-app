import {
  buildAmplienceUrl,
  getProductImage,
  getProductImageProps,
  getProductImageSrcSet,
  isAmplienceUrl,
  useFallbackProductImage,
} from "./product";

const storedUrl = "https://i8.amplience.net/i/jd/shoe?v=1&w=1200&h=850&qlt=92&width=800&height=600&sm=c&fmt=jpg&w=700";
const renditionUrl = (width) => `https://i8.amplience.net/i/jd/shoe?v=1&w=${width}&qlt=90&fmt=auto`;

test("rewrites Amplience renditions and preserves unrelated parameters", () => {
  expect(buildAmplienceUrl(storedUrl, 1800)).toBe(renditionUrl(1800));
  expect(isAmplienceUrl("http://i8.amplience.net/another/path")).toBe(true);
});

test("generates each responsive candidate through 3200w", () => {
  expect(getProductImageSrcSet(storedUrl)?.split(", ")).toEqual(
    [400, 600, 900, 1200, 1800, 2400, 3200].map((width) => `${renditionUrl(width)} ${width}w`)
  );
});

test.each([
  "https://example.com/shoe?w=1200",
  "https://i8.amplience.net.example.com/shoe",
  "https://i8.amplience.net@example.com/shoe",
  "ftp://i8.amplience.net/shoe",
  "/images/shoe.jpg",
  "https://[invalid",
  "",
])("preserves %j without responsive attributes", (url) => {
  expect(isAmplienceUrl(url)).toBe(false);
  expect(buildAmplienceUrl(url, 1800)).toBe(url);
  expect(getProductImageSrcSet(url)).toBeUndefined();
  expect(getProductImageProps(url, { sizes: "100vw" })).toEqual({ src: url });
});

test("provides responsive props for product objects and direct URLs", () => {
  const product = { images: ["", storedUrl] };
  expect(getProductImageProps(product, { sizes: "160px" })).toEqual({
    src: renditionUrl(1200),
    srcSet: getProductImageSrcSet(storedUrl),
    sizes: "160px",
    "data-fallback-src": storedUrl,
  });
  expect(getProductImageProps(storedUrl, { sizes: "823px", defaultWidth: 1800 })).toEqual({
    src: renditionUrl(1800),
    srcSet: getProductImageSrcSet(storedUrl),
    sizes: "823px",
    "data-fallback-src": storedUrl,
  });
  expect(getProductImage(product)).toBe(storedUrl);
});

test("keeps existing product image fallbacks", () => {
  expect(getProductImageProps({ image: "https://[invalid" })).toEqual({ src: "https://[invalid" });
  expect(getProductImageProps({ category: "shoes", name: "Trainer" })).toEqual({
    src: "/images/shoes/Trainer/1.jpg",
  });
  expect(getProductImageProps({ image: "" })).toEqual({ src: "/images/default.jpg" });
});

test.each([storedUrl, renditionUrl(1200)])("tries the stored source %s once before the default", (source) => {
  const props = getProductImageProps(source);
  const image = document.createElement("img");
  image.src = props.src;
  image.srcset = props.srcSet;
  image.setAttribute("data-fallback-src", props["data-fallback-src"]);

  useFallbackProductImage({ currentTarget: image });

  expect(image.hasAttribute("srcset")).toBe(false);
  expect(image.getAttribute("src")).toBe(source);

  useFallbackProductImage({ currentTarget: image });
  expect(image.getAttribute("src")).toBe("/images/default.jpg");

  useFallbackProductImage({ currentTarget: image });
  expect(image.getAttribute("src")).toBe("/images/default.jpg");
});
