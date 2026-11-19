import { extensions } from "@wix/astro/builders";
import { LAYOUT } from "@wix/react-component-schema";
import { withEditorElementDefaults } from "@wix/react-component-utils";
import merge from "deepmerge";
import { editorElement } from "./wholesale-request-form.generated";
import { defaultProps } from "./wholesale-request-form.props";
import componentUrl from "./component.tsx?url";
import componentPreviewUrl from "./component.preview.tsx?url";
import { getCountryCallingCode, type CountryCode } from "libphonenumber-js/min";

// Editor dropdowns hold at most 100 options, so this lists the most common countries.
const PHONE_COUNTRIES: CountryCode[] = [
  "AE", "AR", "AT", "AU", "BD", "BE", "BG", "BH", "BR", "CA",
  "CH", "CL", "CN", "CO", "CR", "CY", "CZ", "DE", "DK", "DO",
  "DZ", "EC", "EE", "EG", "ES", "ET", "FI", "FJ", "FR", "GB",
  "GH", "GR", "GT", "HK", "HR", "HU", "ID", "IE", "IL", "IN",
  "IQ", "IS", "IT", "JM", "JO", "JP", "KE", "KR", "KW", "KZ",
  "LB", "LK", "LT", "LU", "LV", "MA", "MT", "MU", "MX", "MY",
  "NG", "NL", "NO", "NP", "NZ", "OM", "PA", "PE", "PG", "PH",
  "PK", "PL", "PR", "PT", "PY", "QA", "RO", "RS", "RU", "SA",
  "SE", "SG", "SI", "SK", "TH", "TN", "TR", "TT", "TW", "TZ",
  "UA", "UG", "US", "UY", "VE", "VN", "WS", "ZA", "ZW",
];

const regionName = new Intl.DisplayNames(["en"], { type: "region" });
const phoneCountryOptions = PHONE_COUNTRIES.map((code) => ({
  value: code,
  displayName: `${regionName.of(code) ?? code} (+${getCountryCallingCode(code)})`,
})).sort((a, b) => a.displayName.localeCompare(b.displayName));

const editorElementWithDefaults = withEditorElementDefaults(
  {
    ...editorElement,
    data: {
      ...editorElement.data,
      // Replace the generated free-text field with a country dropdown.
      defaultPhoneCountry: {
        displayName: "Default Phone Country Code",
        dataType: "textEnum",
        textEnum: { options: phoneCountryOptions },
      },
    },
  } as typeof editorElement,
  defaultProps,
);

export default extensions.editorReactComponent({
  id: "b00dd1a1-fb32-44cf-8fb3-2e4ee9d295a3",
  type: "WdStrategiesWholesaleAppllication.WholesaleRequestForm",
  displayName: "Wholesale Request Form",
  description:
    "Collect wholesale partner applications from signed-in site members, with customizable fields, labels, and application status messages.",
  editorElement: merge(editorElementWithDefaults, {
    presets: {
      default: {
        displayName: "Harmony / Studio 2",
        thumbnailUrl:
          "{{BASE_URL}}/wholesale-request-form-harmony-thumbnail.png",
      },
    },
    cssProperties: {
      background: {
        defaultValue: "transparent",
      },
    },
    layout: {
      resizeDirection: LAYOUT.RESIZE_DIRECTION.horizontal,
      contentResizeDirection: LAYOUT.CONTENT_RESIZE_DIRECTION.vertical,
    },
  }),
  installation: {
    staticContainer: "HOMEPAGE",
    presets: {
      default: "default",
    },
    initialSize: {
      width: {
        sizingType: LAYOUT.SIZING_TYPE.pixels,
        pixels: 450,
      },
      height: {
        sizingType: LAYOUT.SIZING_TYPE.content,
      },
    },
  },
  resources: {
    client: {
      componentUrl,
    },
    editor: {
      componentUrl: componentPreviewUrl,
    },
  },
});
