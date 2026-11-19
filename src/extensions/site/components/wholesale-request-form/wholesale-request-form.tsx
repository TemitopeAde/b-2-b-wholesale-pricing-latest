import React, { useEffect, useState, type FormEvent } from "react";
import classNames from "classnames";
import { Toaster, toast } from "sonner";
import {
  fieldLabels,
  validationMessages,
} from "../../../../site/wholesale-translations";
import {
  validateSiteForm,
  type SiteFormErrors,
} from "../../../../site/wholesale-form";
import {
  emptyForm,
  useWholesaleApplication,
  type ApplicationFormData,
} from "../../../../site/use-wholesale-application";
import { defaultProps, type WholesaleRequestFormProps } from "./wholesale-request-form.props";
import styles from "./wholesale-request-form.module.css";
import { goBack } from "../../../../site/go-back";
import { PhoneField } from "../../../../site/phone-field";

type Field = {
  key: Exclude<keyof ApplicationFormData, "interestedProducts">;
  label: string;
  visible?: boolean;
  type?: string;
  options?: string[];
  placeholder?: string;
  /** First, empty option of a select. */
  prompt?: string;
};

// Fields whose casing matters; every other text field gets a capital first letter.
const KEEP_CASE = ["email", "website", "phone"];

export default function WholesaleRequestForm(props: WholesaleRequestFormProps) {
  const {
    id,
    className,
    direction,
    a11y,
    elementProps,
    language = "en",
    title,
    benefitsText,
    submitButtonText,
    successTitle,
    successMessage,
    productCategoriesList = "",
    hearAboutUsList = "",
    estimatedVolumeList = defaultProps.estimatedVolumeList,
    onClick,
    onMouseIn,
    onMouseOut,
    onFocus,
    onBlur,
    onChange,
  } = props;
  // Always load the member, like the widget. useIsEditMode() reported "editor" on the
  // live site, which skipped the member lookup and left the email empty.
  const state = useWholesaleApplication(true);
  const [errors, setErrors] = useState<SiteFormErrors>({});
  const labels = fieldLabels[language] || fieldLabels["en"]!;
  const validation = validationMessages[language] || validationMessages["en"]!;
  const parts = elementProps;
  const options = (list: string) =>
    list
      .split("\n")
      .map((value) => value.trim())
      .filter(Boolean);
  const groups: {
    label: string;
    header?: boolean;
    fields: Field[];
    products?: boolean;
  }[] = [
    {
      label: props.businessInfoSectionLabel || labels["businessInfo"]!,
      header: props.showBusinessInfoHeader,
      fields: [
        {
          key: "businessName",
          visible: props.showBusinessName,
          label: props.businessNameLabel || labels["businessName"]!,
          placeholder: labels["businessName"],
        },
        {
          key: "businessType",
          visible: props.showBusinessType,
          label: props.businessTypeLabel || labels["businessType"]!,
          prompt: labels["selectBusinessType"],
          options: [
            "Retail Store",
            "Online Retailer",
            "Distributor",
            "Reseller",
            "Restaurant/Food Service",
            "Construction Company",
            "Manufacturing",
            "Other",
          ],
        },
        {
          key: "yearsInBusiness",
          visible: props.showYearsInBusiness,
          label: props.yearsInBusinessLabel || labels["yearsInBusiness"]!,
          prompt: labels["selectYears"],
          options: [
            "Less than 1 year",
            "1-2 years",
            "3-5 years",
            "6-10 years",
            "11-20 years",
            "More than 20 years",
          ],
        },
        {
          key: "annualRevenue",
          visible: props.showAnnualRevenue,
          label: props.annualRevenueLabel || labels["annualRevenue"]!,
          prompt: labels["selectRevenue"],
          options: [
            "Under $100K",
            "$100K - $500K",
            "$500K - $1M",
            "$1M - $5M",
            "$5M - $10M",
            "Over $10M",
          ],
        },
        {
          key: "numberOfLocations",
          visible: props.showNumberOfLocations,
          label: props.numberOfLocationsLabel || labels["numberOfLocations"]!,
          type: "number",
          placeholder: "e.g., 1",
        },
        {
          key: "website",
          visible: props.showWebsite,
          label: props.websiteLabel || labels["website"]!,
          type: "url",
          placeholder: "https://yourwebsite.com",
        },
      ],
    },
    {
      label: props.contactInfoSectionLabel || labels["contactInfo"]!,
      header: props.showContactInfoHeader,
      fields: [
        {
          key: "contactName",
          visible: props.showContactName,
          label: props.contactNameLabel || labels["contactName"]!,
          placeholder: labels["contactName"],
        },
        {
          key: "email",
          visible: props.showEmail,
          label: props.emailLabel || labels["email"]!,
          type: "email",
        },
        {
          key: "phone",
          visible: props.showPhone,
          label: props.phoneLabel || labels["phone"]!,
          type: "tel",
        },
      ],
    },
    {
      label: props.credentialsSectionLabel || labels["credentials"]!,
      header: props.showCredentialsHeader,
      fields: [
        {
          key: "resaleCertificate",
          visible: props.showResaleCertificate,
          label: props.resaleCertificateLabel || labels["resaleCertificate"]!,
          placeholder: labels["resaleCertificate"],
        },
        {
          key: "taxId",
          visible: props.showTaxId,
          label: props.taxIdLabel || labels["taxId"]!,
          placeholder: "XX-XXXXXXX",
        },
      ],
    },
    {
      label: props.productInterestSectionLabel || labels["productInterest"]!,
      header: props.showProductInterestHeader,
      products: props.showProductCategories,
      fields: [
        {
          key: "estimatedMonthlyVolume",
          visible: props.showEstimatedVolume,
          label: props.estimatedVolumeLabel || labels["estimatedVolume"]!,
          prompt: labels["selectVolume"],
          options: options(estimatedVolumeList || defaultProps.estimatedVolumeList),
        },
      ],
    },
    {
      label: props.additionalInfoSectionLabel || labels["additionalInfo"]!,
      header: props.showAdditionalInfoHeader,
      fields: [
        {
          key: "hearAboutUs",
          visible: props.showHearAboutUs,
          label: props.hearAboutUsLabel || labels["hearAboutUs"]!,
          options: options(hearAboutUsList),
        },
        {
          key: "additionalInfo",
          visible: props.showAdditionalInfo,
          label:
            props.additionalInfoFieldLabel || labels["additionalInfoField"]!,
          type: "textarea",
          placeholder: labels["additionalInfoField"],
        },
      ],
    },
  ];

  function update(key: Field["key"], value: string) {
    if (!KEEP_CASE.includes(key))
      value = value.charAt(0).toUpperCase() + value.slice(1);
    state.setData((previous) => ({ ...previous, [key]: value }));
    setErrors((previous) => ({ ...previous, [key]: undefined }));
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (state.loading || state.submitting || state.error) return;
    // No login gate: visitors the site doesn't recognise as members apply as guests
    // with the email they type (see submitGuestApplication).
    const errors = validateSiteForm(
      state.data,
      {
        contactName: props.showContactName !== false,
        email: props.showEmail !== false,
        phone: props.showPhone !== false,
        website: Boolean(props.showWebsite),
      },
      // The email is typed here, so an empty email asks for the login email
      // instead of "Kindly login to enter your email".
      { ...validation, emailRequired: validation["emailHint"]! },
    );
    setErrors(errors);
    if (Object.keys(errors).length) return;
    const visibleKeys = groups.flatMap((group) =>
      group.fields.filter((field) => field.visible).map((field) => field.key),
    );
    const submitted = { ...emptyForm };
    for (const key of visibleKeys) submitted[key] = state.data[key];
    if (props.showProductCategories)
      submitted.interestedProducts = state.data.interestedProducts;
    await state.submit(submitted);
  }
  // VAT auto-approval can approve an application as it is submitted.
  const justSubmitted = state.submitted && state.status !== "approved";
  const statusTitle = justSubmitted
    ? successTitle || labels["successTitle"]
    : state.status === "approved"
      ? labels["alreadyApprovedTitle"]
      : state.status === "rejected"
        ? labels["rejectedTitle"]
        : labels["pendingTitle"];
  const statusMessage = justSubmitted
    ? successMessage || labels["pendingMsg"]
    : state.status === "approved"
      ? labels["alreadyApprovedMsg"]
      : state.status === "rejected"
        ? labels["rejectedMsg"]
        : labels["pendingMsg"];
  const showStatus = Boolean(state.application);
  // Load and submit failures show as a toast, as in the widget.
  useEffect(() => {
    if (state.error) toast.error(labels["submissionError"]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.error]);
  useEffect(() => {
    if (state.submitted) toast.success(successTitle || labels["successTitle"]);
    // Only fire when the submission completes, not when labels change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.submitted]);
  return (
    <div
      id={id}
      dir={direction}
      lang={language}
      aria-label={a11y?.ariaLabel}
      className={classNames(
        "wholesale-request-form",
        styles.root,
        styles.fallbackDirection,
        className,
      )}
    >
      <Toaster position="top-center" richColors closeButton />
      <h2
        {...parts?.heading}
        className={classNames(
          "wholesale-request-form-heading",
          styles.heading,
          parts?.heading?.className,
        )}
      >
        {title || labels["formTitle"]}
      </h2>
      <p
        {...parts?.description}
        hidden={!benefitsText}
        className={classNames(
          "wholesale-request-form-description",
          styles.description,
          parts?.description?.className,
        )}
      >
        {benefitsText}
      </p>
      <div
        {...parts?.status}
        role="status"
        hidden={!showStatus}
        className={classNames(
          "wholesale-request-form-status",
          styles.status,
          parts?.status?.className,
        )}
      >
        <h3
          {...parts?.statusHeading}
          className={classNames(
            "wholesale-request-form-status-heading",
            styles.statusHeading,
            parts?.statusHeading?.className,
          )}
        >
          {statusTitle}
        </h3>
        <p
          {...parts?.statusMessage}
          className={classNames(
            "wholesale-request-form-status-message",
            styles.statusMessage,
            parts?.statusMessage?.className,
          )}
        >
          {statusMessage}
        </p>
        <p
          {...parts?.statusMessage}
          hidden={
            state.submitted ||
            state.status !== "pending" ||
            !state.application?.["submissionDate"]
          }
          className={classNames(
            "wholesale-request-form-status-message",
            styles.statusMessage,
            styles.statusMeta,
            parts?.statusMessage?.className,
          )}
        >
          {labels["submittedOn"]}{" "}
          {state.application?.["submissionDate"]
            ? new Date(
                String(state.application["submissionDate"]),
              ).toLocaleDateString()
            : ""}
        </p>
        <button
          {...parts?.backButton}
          type="button"
          hidden={!state.submitted}
          onClick={goBack}
          className={classNames(
            "wholesale-request-form-back-button",
            styles.submitButton,
            styles.backButton,
            parts?.backButton?.className,
          )}
        >
          {labels["backButton"] || "Back"}
        </button>
      </div>
      <form
        hidden={showStatus}
        noValidate
        onSubmit={submit}
        onChange={onChange}
        onMouseEnter={onMouseIn}
        onMouseLeave={onMouseOut}
        onFocus={onFocus}
        onBlur={onBlur}
        aria-busy={state.loading || state.submitting}
        className={styles.form}
      >
        {groups.map((group, index) => {
          const showGroup = Boolean(
            group.products || group.fields.some((field) => field.visible),
          );
          return (
            <fieldset
              key={index}
              hidden={!showGroup}
              disabled={
                state.loading || state.submitting || showStatus || !showGroup
              }
              className={styles.section}
            >
              <legend
                {...parts?.sectionHeading}
                hidden={group.header === false}
                className={classNames(
                  "wholesale-request-form-section-heading",
                  styles.sectionHeading,
                  parts?.sectionHeading?.className,
                )}
              >
                {group.label}
              </legend>
              {group.fields.map((field) => {
                const fieldId = `${id}-${field.key}`;
                const error = errors[field.key as keyof typeof errors];
                const required = ["contactName", "email", "phone"].includes(
                  field.key,
                );
                return (
                  <div
                    key={field.key}
                    hidden={!field.visible}
                    className={styles.field}
                  >
                    <label
                      {...parts?.fieldLabel}
                      htmlFor={fieldId}
                      className={classNames(
                        "wholesale-request-form-field-label",
                        styles.fieldLabel,
                        parts?.fieldLabel?.className,
                      )}
                    >
                      {field.label}
                      {required ? " *" : ""}
                    </label>
                    {field.options ? (
                      <select
                        {...parts?.select}
                        id={fieldId}
                        disabled={!field.visible}
                        value={state.data[field.key]}
                        onChange={(event) =>
                          update(field.key, event.target.value)
                        }
                        className={classNames(
                          "wholesale-request-form-select",
                          styles.select,
                          parts?.select?.className,
                        )}
                      >
                        <option value="">
                          {field.prompt || labels["selectOption"]}
                        </option>
                        {field.options.map((option) => (
                          <option key={option} value={option}>
                            {option}
                          </option>
                        ))}
                      </select>
                    ) : field.type === "textarea" ? (
                      <textarea
                        {...parts?.textarea}
                        id={fieldId}
                        placeholder={field.placeholder}
                        disabled={!field.visible}
                        value={state.data[field.key]}
                        onChange={(event) =>
                          update(field.key, event.target.value)
                        }
                        className={classNames(
                          "wholesale-request-form-textarea",
                          styles.textarea,
                          parts?.textarea?.className,
                        )}
                      />
                    ) : field.key === "phone" ? (
                      <PhoneField
                        id={fieldId}
                        locale={language}
                        countryLabel={labels["countryCode"]}
                        defaultCountry={props.defaultPhoneCountry}
                        value={state.data.phone}
                        onChange={(value) => update("phone", value)}
                        disabled={!field.visible}
                        invalid={Boolean(error)}
                        describedBy={error ? `${fieldId}-error` : undefined}
                        countryProps={{
                          ...parts?.select,
                          className: classNames(
                            "wholesale-request-form-select",
                            styles.select,
                            parts?.select?.className,
                          ),
                        }}
                        inputProps={{
                          ...parts?.input,
                          className: classNames(
                            "wholesale-request-form-input",
                            styles.input,
                            parts?.input?.className,
                          ),
                        }}
                      />
                    ) : (
                      <input
                        {...parts?.input}
                        id={fieldId}
                        type={field.type || "text"}
                        placeholder={
                          field.key === "email"
                            ? labels["email"]
                            : field.placeholder
                        }
                        min={field.type === "number" ? 1 : undefined}
                        onKeyDown={
                          field.type === "number"
                            ? (event) => {
                                if (["-", "+", "e", "E"].includes(event.key))
                                  event.preventDefault();
                              }
                            : undefined
                        }
                        onWheel={
                          field.type === "number"
                            ? (event) => event.currentTarget.blur()
                            : undefined
                        }
                        disabled={!field.visible}
                        autoComplete={
                          field.key === "contactName"
                            ? "name"
                            : field.key === "email"
                              ? "email"
                              : "off"
                        }
                        value={state.data[field.key]}
                        onChange={(event) =>
                          update(
                            field.key,
                            field.type === "number"
                              ? event.target.value.replace(/^-+/, "")
                              : event.target.value,
                          )
                        }
                        aria-invalid={Boolean(error)}
                        aria-describedby={
                          [
                            field.key === "email" ? `${fieldId}-hint` : "",
                            error ? `${fieldId}-error` : "",
                          ]
                            .filter(Boolean)
                            .join(" ") || undefined
                        }
                        className={classNames(
                          "wholesale-request-form-input",
                          styles.input,
                          parts?.input?.className,
                        )}
                      />
                    )}
                    {field.key === "email" && (
                      <p id={`${fieldId}-hint`} className={styles.hint}>
                        {validation["emailHint"]}
                      </p>
                    )}
                    <p
                      {...parts?.error}
                      id={`${fieldId}-error`}
                      role="alert"
                      hidden={!error}
                      className={classNames(
                        "wholesale-request-form-error",
                        styles.error,
                        parts?.error?.className,
                      )}
                    >
                      {error}
                    </p>
                  </div>
                );
              })}
              {group.products !== undefined && (
                <fieldset
                  hidden={!group.products}
                  disabled={!group.products}
                  className={styles.productOptions}
                >
                  <legend>
                    {props.productCategoriesLabel ||
                      labels["productCategories"]}
                  </legend>
                  {options(productCategoriesList).map((category, index) => (
                    <label
                      key={category}
                      {...parts?.productOption}
                      className={classNames(
                        "wholesale-request-form-product-option",
                        styles.productOption,
                        parts?.productOption?.className,
                      )}
                    >
                      <input
                        {...parts?.productCheckbox}
                        id={`${id}-category-${index}`}
                        type="checkbox"
                        checked={state.data.interestedProducts.includes(
                          category,
                        )}
                        onChange={(event) =>
                          state.setData((previous) => ({
                            ...previous,
                            interestedProducts: event.target.checked
                              ? [...previous.interestedProducts, category]
                              : previous.interestedProducts.filter(
                                  (value) => value !== category,
                                ),
                          }))
                        }
                        className={classNames(
                          "wholesale-request-form-product-checkbox",
                          styles.productCheckbox,
                          parts?.productCheckbox?.className,
                        )}
                      />
                      {category}
                    </label>
                  ))}
                </fieldset>
              )}
            </fieldset>
          );
        })}
        <button
          {...parts?.submitButton}
          onClick={onClick}
          type="submit"
          disabled={state.loading || state.submitting}
          className={classNames(
            "wholesale-request-form-submit-button",
            styles.submitButton,
            parts?.submitButton?.className,
          )}
        >
          {state.submitting
            ? labels["submitting"]
            : submitButtonText || labels["submitButton"]}
        </button>
      </form>
    </div>
  );
}
