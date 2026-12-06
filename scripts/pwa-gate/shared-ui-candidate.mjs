import {
  bottomBarDesign, colorSchemes, iconSet, ready, routeCases, simulatedIPhoneInset, viewports,
} from "./shared-ui-routes.mjs";

const [origin, engine] = process.argv.slice(2);
const mobileBar = "#mobile-nav";
const sampledControl = `${mobileBar} > a[href="#home"]`;
const secondaryHref = "#decisions";
const primaryControls = ["#home", "#lanes", "#analytics"].map((hash) => `${mobileBar} > a[href="${hash}"]`);

// Use the same scheduled routes as the existing audit. Its independent router
// inventory and both scheduled/rendered coverage checks remain authoritative.
const pageCases = (routes, sizes) => sizes.flatMap(([width, height]) =>
  colorSchemes.flatMap((theme) => routes.map(({ hash, view }) => ({
    url: new URL(hash, origin).href, ready: ready(view), width, height, theme,
  }))));

const isWebKit = engine === "webkit";
const routes = isWebKit ? routeCases.filter(({ hash }) => hash === "#home") : routeCases;
const phone = pageCases(routes, viewports.filter(([width]) => width === 390));
const nativeInset = 0;
const { normalPadding, controlPadding } = bottomBarDesign;

const ui = {
  topbars: isWebKit ? phone : pageCases(routes, viewports),
  icon_family: iconSet,
  primary_tabs: phone.flatMap((page) => primaryControls.map((control) => ({ ...page, control }))),
  more_menus: phone.map((page) => ({
    ...page,
    bar: mobileBar,
    name: "More",
    panel: "#more-popover",
    destination: `#more-popover [role="menuitem"][href="${secondaryHref}"]:visible`,
  })),
  secondary_href: secondaryHref,
  bottom_bars: phone.map((page) => ({
    ...page,
    bar: mobileBar,
    control: sampledControl,
    label: `${sampledControl} [data-ui-label]:visible`,
    inset_scope: ":root",
    inset_property: "--tabbar-inset",
  })),
  native_inset: nativeInset,
  synthetic_inset: simulatedIPhoneInset,
  native_control_gap: nativeInset + normalPadding,
  native_content_gap: nativeInset + normalPadding + controlPadding,
  synthetic_control_gap: simulatedIPhoneInset + normalPadding,
  synthetic_content_gap: simulatedIPhoneInset + normalPadding + controlPadding,
};

console.log(JSON.stringify({ ui }, null, 2));
