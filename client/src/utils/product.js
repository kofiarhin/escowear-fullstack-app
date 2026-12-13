export const getProductImage = (product = {}) => {
  const remoteImage = product.image || product.images?.find(Boolean);
  if (remoteImage) return remoteImage;

  if (product.category && product.name) {
    return `/images/${product.category}/${product.name}/1.jpg`;
  }

  return "/images/default.jpg";
};

const AMPLIENCE_WIDTHS = [400, 600, 900, 1200, 1800, 2400, 3200];

const parseAmplienceUrl = (url) => {
  if (typeof url !== "string") return undefined;

  try {
    const parsed = new URL(url);
    if (parsed.hostname === "i8.amplience.net" && ["https:", "http:"].includes(parsed.protocol)) {
      return parsed;
    }
  } catch {
    // Keep stored URLs that cannot be parsed as absolute URLs.
  }
  return undefined;
};

export const isAmplienceUrl = (url) => Boolean(parseAmplienceUrl(url));

const formatAmplienceUrl = (url, width) => {
  const rendition = new URL(url);
  for (const param of ["w", "h", "qlt", "width", "height", "sm", "fmt"]) {
    rendition.searchParams.delete(param);
  }
  rendition.searchParams.set("w", width);
  rendition.searchParams.set("qlt", "90");
  rendition.searchParams.set("fmt", "auto");
  return rendition.href;
};

export const buildAmplienceUrl = (url, width) => {
  const parsed = parseAmplienceUrl(url);
  return parsed ? formatAmplienceUrl(parsed, width) : url;
};

const formatAmplienceSrcSet = (url) =>
  AMPLIENCE_WIDTHS.map((width) => `${formatAmplienceUrl(url, width)} ${width}w`).join(", ");

export const getProductImageSrcSet = (url) => {
  const parsed = parseAmplienceUrl(url);
  return parsed ? formatAmplienceSrcSet(parsed) : undefined;
};

export const getProductImageProps = (productOrUrl, { sizes, defaultWidth = 1200 } = {}) => {
  const src = typeof productOrUrl === "string" ? productOrUrl : getProductImage(productOrUrl ?? {});
  const parsed = parseAmplienceUrl(src);
  if (!parsed) return { src };

  return {
    src: formatAmplienceUrl(parsed, defaultWidth),
    srcSet: formatAmplienceSrcSet(parsed),
    sizes,
    "data-fallback-src": src,
  };
};

export const useFallbackProductImage = ({ currentTarget: image }) => {
  const src = image.getAttribute("src");
  if (src === "/images/default.jpg") return;

  const fallbackSrc = image.getAttribute("data-fallback-src");
  const hadSrcSet = image.hasAttribute("srcset");

  image.removeAttribute("srcset");
  image.src = fallbackSrc && (hadSrcSet || src !== fallbackSrc) ? fallbackSrc : "/images/default.jpg";
};

export const formatProductPrice = (product = {}) => {
  const price = Number(product.price);
  if (!Number.isFinite(price)) return null;

  try {
    return new Intl.NumberFormat("en-GB", {
      style: "currency",
      currency: product.currency || "GBP",
    }).format(price);
  } catch {
    return new Intl.NumberFormat("en-GB", {
      style: "currency",
      currency: "GBP",
    }).format(price);
  }
};

export const formatProductCategory = (product = {}) => {
  const category = product.source?.category || product.category || "Sneakers";
  const label = String(category).replace(/-/g, " ").trim();
  return label ? `${label.charAt(0).toUpperCase()}${label.slice(1)}` : "Sneakers";
};

export const formatProductSize = (size) => {
  const label = String(size || "").trim();
  if (!label) return null;
  return /^UK\b/i.test(label) ? label : `UK ${label}`;
};

export const getAvailabilityLabel = (product = {}) => {
  if (product.inStock === false) return "Sold out";
  const sizeCount = Array.isArray(product.sizes) ? product.sizes.length : 0;
  return sizeCount ? `${sizeCount} sizes available` : "Available";
};
