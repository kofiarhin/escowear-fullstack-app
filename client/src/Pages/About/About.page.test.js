import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { PRIMARY_NAV } from "../../components/Header/navigation";
import About from "./About.page";

function openAbout() {
  render(
    <MemoryRouter initialEntries={["/about"]}>
      <Routes><Route path="/about" element={<About />} /></Routes>
    </MemoryRouter>,
  );
}

const initialPolicyStatus = process.env.REACT_APP_POLICIES_STATUS;
afterEach(() => {
  if (initialPolicyStatus === undefined) delete process.env.REACT_APP_POLICIES_STATUS;
  else process.env.REACT_APP_POLICIES_STATUS = initialPolicyStatus;
});

test("a direct About visit explains the order process and points to real next steps", () => {
  openAbout();
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/Authentic sneakers.*No borders/i);
  expect(screen.getAllByRole("listitem")).toHaveLength(4);
  expect(screen.getByText(/verify payment manually/i)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Shop sneakers" })).toHaveAttribute("href", "/store");
  expect(screen.getByRole("link", { name: "Track order" })).toHaveAttribute("href", "/track-order");
  expect(PRIMARY_NAV.find(({ id }) => id === "about").to).toBe("/about");
});

test.each([["hidden", null], ["draft", null], ["published", "/policies"]])(
  "shows the policy link only for published copy (%s)",
  (status, href) => {
    process.env.REACT_APP_POLICIES_STATUS = status;
    openAbout();
    const link = screen.queryByRole("link", { name: "Shop policies" });
    expect(link?.getAttribute("href") ?? null).toBe(href);
  },
);
