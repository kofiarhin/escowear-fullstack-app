import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Provider } from "react-redux";
import { applyMiddleware, createStore } from "redux";
import thunkMiddleware from "redux-thunk";
import App from "./App";
import reducers from "./redux/reducers";

const products = [
  {
    _id: "product-1",
    name: "Nike Air Max Dn8",
    category: "shoes",
    color: "black",
    price: 164.99,
    currency: "GBP",
    image: "https://example.test/nike-air-max-dn8.jpg",
    sizes: ["8", "9", "10"],
    inStock: true,
    retailer: { slug: "nike", name: "Nike" },
    productUrl: "https://example.test/products/nike-air-max-dn8",
    source: { category: "lifestyle-shoes" },
  },
];

const productPage = {
  items: products,
  pagination: { total: 25, page: 1, limit: 8, pages: 4 },
};

const featuredPage = { items: products, version: 1 };

const heroPage = {
  items: [{
    id: "slide-1",
    productId: "product-1",
    productName: "Nike Air Max Dn8",
    productInStock: true,
    headline: "AIR MAX, ALL DAY",
    description: "Authentic pairs sourced in the UK.",
    desktopImage: "https://example.test/hero.jpg",
    mobileImage: "https://example.test/hero-mobile.jpg",
    order: 0,
  }],
};

beforeEach(() => {
  window.history.pushState({}, "", "/");
  localStorage.clear();
  sessionStorage.clear();
  global.fetch = jest.fn().mockImplementation((path) => Promise.resolve({
    ok: true,
    json: async () => {
      if (path === "/api/hero-slides") return heroPage;
      if (path === "/api/featured-sneakers") return featuredPage;
      return productPage;
    },
  }));
});

afterEach(() => {
  jest.restoreAllMocks();
});

const renderApp = () => {
  const store = createStore(reducers, applyMiddleware(thunkMiddleware));
  return render(
    <Provider store={store}>
      <App />
    </Provider>
  );
};

test("renders the sneaker homepage and products from the API", async () => {
  renderApp();

  // Image-only hero API records still render; video is preferred per slide when present.
  expect(
    await screen.findByRole("heading", { name: "AIR MAX, ALL DAY" })
  ).toBeInTheDocument();
  expect(screen.getByRole("link", { name: /shop now/i })).toHaveAttribute(
    "href",
    "/details/product-1"
  );

  expect(await screen.findAllByText("Nike Air Max Dn8")).not.toHaveLength(0);
  expect(screen.getAllByText("£164.99")).not.toHaveLength(0);
  expect(screen.getAllByRole("img", { name: /nike air max dn8/i })[0]).toHaveAttribute(
    "src",
    "https://example.test/nike-air-max-dn8.jpg"
  );
  await waitFor(() =>
    expect(global.fetch).toHaveBeenCalledWith(
      "/api/products?limit=4&page=1"
    )
  );
  expect(global.fetch).toHaveBeenCalledWith(
    "/api/hero-slides",
    expect.objectContaining({ signal: expect.any(AbortSignal) })
  );
  expect(global.fetch).toHaveBeenCalledWith(
    "/api/featured-sneakers",
    expect.objectContaining({ signal: expect.any(AbortSignal) })
  );
});

test("opens and closes the accessible navigation menu", async () => {
  renderApp();
  await screen.findAllByText("Nike Air Max Dn8");

  await userEvent.click(
    screen.getByRole("button", { name: /open navigation/i })
  );

  const navigation = screen.getByRole("dialog", { name: /site navigation/i });
  expect(navigation).toBeInTheDocument();
  expect(within(navigation).getByRole("link", { name: /shop/i })).toHaveAttribute(
    "href",
    "/store"
  );
  expect(within(navigation).getByRole("link", { name: /new releases/i })).toHaveAttribute(
    "href",
    "/#latest-releases"
  );

  await userEvent.click(
    screen.getByRole("button", { name: /close navigation/i })
  );
  expect(
    screen.queryByRole("dialog", { name: /site navigation/i })
  ).not.toBeInTheDocument();
});

test("loads the store from search and page query parameters", async () => {
  window.history.pushState(
    {},
    "",
    "/store?search=nike&page=2"
  );
  global.fetch.mockResolvedValue({
    ok: true,
    json: async () => ({
      items: products,
      pagination: { total: 25, page: 2, limit: 24, pages: 4 },
    }),
  });

  renderApp();

  expect(await screen.findByText("Nike Air Max Dn8")).toBeInTheDocument();
  expect(
    screen.getByRole("heading", { name: "Sneakers / nike" })
  ).toBeInTheDocument();
  expect(screen.getByText("25 sneakers")).toBeInTheDocument();
  expect(screen.getByText("Page 2 of 4")).toBeInTheDocument();
  expect(global.fetch).toHaveBeenCalledWith(
    "/api/products?search=nike&limit=24&page=2"
  );
});

test("renders imported product details and preserves cart navigation", async () => {
  window.history.pushState({}, "", "/details/product-1");
  global.fetch.mockResolvedValue({
    ok: true,
    json: async () => products[0],
  });

  renderApp();

  expect(
    await screen.findByRole("heading", { name: "Nike Air Max Dn8" })
  ).toBeInTheDocument();
  expect(screen.getByText("£164.99")).toBeInTheDocument();
  expect(screen.getByText("UK 8")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: /view at nike/i })).toHaveAttribute(
    "href",
    "https://example.test/products/nike-air-max-dn8"
  );

  await userEvent.click(screen.getByRole("button", { name: "UK 8" }));
  await userEvent.click(screen.getByRole("button", { name: /add to cart/i }));
  expect(window.location.pathname).toBe("/cart");
  expect(JSON.parse(localStorage.getItem("escowear-cart-v1"))).toEqual([
    expect.objectContaining({
      productId: "product-1",
      size: "UK 8",
      quantity: 1,
    }),
  ]);
});

test("the detail image placeholder clears on load and resets for another view", async () => {
  window.history.pushState({}, "", "/details/product-1");
  const alternate = "https://example.test/nike-air-max-dn8-side.jpg";
  global.fetch.mockResolvedValue({
    ok: true,
    json: async () => ({ ...products[0], images: [alternate] }),
  });

  renderApp();

  const image = await screen.findByRole("img", { name: "Nike Air Max Dn8" });
  const imageContainer = screen.getByTestId("details-main-image");
  expect(imageContainer).toHaveClass("is-loading");
  fireEvent.load(image);
  expect(imageContainer).not.toHaveClass("is-loading");

  const thumbnails = screen.getByLabelText("Choose product image");
  await userEvent.click(within(thumbnails).getAllByRole("button")[1]);
  const nextImage = screen.getByRole("img", { name: "Nike Air Max Dn8" });
  expect(nextImage).toHaveAttribute("src", alternate);
  expect(imageContainer).toHaveClass("is-loading");
  fireEvent.load(nextImage);
  expect(imageContainer).not.toHaveClass("is-loading");
});

test("product details heart saves the sneaker and the wishlist route lists it", async () => {
  window.history.pushState({}, "", "/details/product-1");
  global.fetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => products[0],
  });

  renderApp();

  await userEvent.click(
    await screen.findByRole("button", { name: "Save Nike Air Max Dn8 to wishlist" })
  );
  expect(JSON.parse(localStorage.getItem("escowear-wishlist-v1"))).toEqual(["product-1"]);

  await userEvent.click(screen.getByRole("link", { name: "Wishlist, 1 saved item" }));
  expect(window.location.pathname).toBe("/wishlist");
  expect(await screen.findByRole("heading", { name: "Wishlist" })).toBeInTheDocument();
  expect(await screen.findByRole("link", { name: "Nike Air Max Dn8" })).toHaveAttribute("href", "/details/product-1");
});
