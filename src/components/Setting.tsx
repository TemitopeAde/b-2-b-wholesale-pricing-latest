import React, { type FC, useState, useEffect } from 'react';
import {
  Accordion,
  Badge,
  Box,
  Button,
  Card,
  FormField,
  Input,
  LoadingBlock,
  Notice,
  Page,
  PageHeader,
  Select,
  Text,
  ToggleSwitch,
} from './ui';
import { DashIcons } from './Dashboard/icons';
import st from './Setting.module.css';
import ReactQuill from 'react-quill';
import 'react-quill/dist/quill.snow.css';
import { dashboard } from '@wix/dashboard';
import {
  generatePublicPricingAccessToken,
  getConfiguration,
  saveConfiguration,
} from '../backend/pricing.client';

const PUBLIC_PRICING_DOCS_MODAL_ID = '75596871-696b-4294-8bc7-4ee498d5d3bd';

interface NotificationSettings {
  customerRegistrations: boolean;
  approvalEmails: boolean;
  rejectionEmails: boolean;
}

interface VatSettings {
  autoApprove: boolean;
  defaultCountry: string;
}

const DEFAULT_VAT_SETTINGS: VatSettings = { autoApprove: false, defaultCountry: '' };

// VIES country codes (EL = Greece, XI = Northern Ireland).
const VAT_COUNTRIES: Array<[string, string]> = [
  ['AT', 'Austria'], ['BE', 'Belgium'], ['BG', 'Bulgaria'], ['HR', 'Croatia'], ['CY', 'Cyprus'],
  ['CZ', 'Czechia'], ['DK', 'Denmark'], ['EE', 'Estonia'], ['FI', 'Finland'], ['FR', 'France'],
  ['DE', 'Germany'], ['EL', 'Greece'], ['HU', 'Hungary'], ['IE', 'Ireland'], ['IT', 'Italy'],
  ['LV', 'Latvia'], ['LT', 'Lithuania'], ['LU', 'Luxembourg'], ['MT', 'Malta'], ['NL', 'Netherlands'],
  ['XI', 'Northern Ireland'], ['PL', 'Poland'], ['PT', 'Portugal'], ['RO', 'Romania'], ['SK', 'Slovakia'],
  ['SI', 'Slovenia'], ['ES', 'Spain'], ['SE', 'Sweden'],
];

interface EmailTemplate {
  subject: string;
  bodyText: string;
}

interface EmailTemplates {
  approval: EmailTemplate;
  rejection: EmailTemplate;
  customerRegistration: EmailTemplate;
}

interface ConfigurationData {
  _id?: string;
  notificationSettings: NotificationSettings;
  emailTemplates?: EmailTemplates;
  vatSettings?: VatSettings;
  updatedDate?: Date;
  updatedBy?: string;
}

interface ValidationErrors {
  [key: string]: string;
}

const DEFAULT_EMAIL_TEMPLATES: EmailTemplates = {
  approval: {
    subject: 'Your Wholesale Access Is Approved',
    bodyText: '<p>We are pleased to let you know that your wholesale access has been <strong>approved</strong>.</p><p>You can now log in to your account to view wholesale pricing on eligible products and place orders at your discounted rates.</p><p>If you have any questions or need help getting started, please contact our team.</p>',
  },
  rejection: {
    subject: 'Wholesale Access Update',
    bodyText: '<p>Your wholesale access is no longer active.</p><p>You can continue shopping at regular retail prices. If you have questions about your access, please contact our team.</p>',
  },
  customerRegistration: {
    subject: 'New Wholesale Application Received',
    bodyText: '<p>A new wholesale partner application has been submitted and is awaiting your review.</p><p>Please log into your dashboard to view the full application details and take action.</p>',
  },
};

export const SettingsView: FC = () => {
  const [notifications, setNotifications] = useState<NotificationSettings>({
    customerRegistrations: true,
    approvalEmails: true,
    rejectionEmails: true,
  });
  const [emailTemplates, setEmailTemplates] = useState<EmailTemplates>(DEFAULT_EMAIL_TEMPLATES);
  const [originalEmailTemplates, setOriginalEmailTemplates] = useState<EmailTemplates>(DEFAULT_EMAIL_TEMPLATES);

  const [vatSettings, setVatSettings] = useState<VatSettings>(DEFAULT_VAT_SETTINGS);
  const [originalVatSettings, setOriginalVatSettings] = useState<VatSettings>(DEFAULT_VAT_SETTINGS);

  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [hasChanges, setHasChanges] = useState(false);
  const [originalSettings, setOriginalSettings] = useState<NotificationSettings | null>(null);
  const [configurationId, setConfigurationId] = useState<string | null>(null);
  const [errors, setErrors] = useState<ValidationErrors>({});
  const [success, setSuccess] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [wixAccessTokenError, setWixAccessTokenError] = useState<string | null>(null);
  const [wixAccessToken, setWixAccessToken] = useState<string | null>(null);
  const [wixAccessTokenExpiresAt, setWixAccessTokenExpiresAt] = useState<string | null>(null);
  const [wixAccessTokenLoading, setWixAccessTokenLoading] = useState(false);

  // Load settings on component mount
  useEffect(() => {
    loadSettings();
  }, []);

  const handleGenerateWixAccessToken = async () => {
    setWixAccessTokenLoading(true);
    setWixAccessTokenError(null);
    setWixAccessToken(null);
    setWixAccessTokenExpiresAt(null);
    try {
      const result = await generatePublicPricingAccessToken();
      setWixAccessToken(result.accessToken);
      setWixAccessTokenExpiresAt(new Date(Date.now() + result.expiresIn * 1000).toISOString());
    } catch (error) {
      setWixAccessTokenError(error instanceof Error ? error.message : 'Unable to generate the Wix access token.');
    } finally {
      setWixAccessTokenLoading(false);
    }
  };

  const handleCopyWixAccessToken = async () => {
    if (!wixAccessToken) return;
    try {
      await navigator.clipboard.writeText(wixAccessToken);
      setSuccess('Wix access token copied. Keep it in a trusted backend only.');
    } catch {
      setWixAccessTokenError('Copy was blocked by the browser. Select and copy the token manually.');
    }
  };

  const openPublicPricingDocs = () => {
    dashboard.openModal({ modalId: PUBLIC_PRICING_DOCS_MODAL_ID });
  };

  // Track changes
  useEffect(() => {
    if (originalSettings) {
      const notifChanged = Object.keys(notifications).some(
        key => notifications[key as keyof NotificationSettings] !== originalSettings[key as keyof NotificationSettings]
      );
      const templateChanged =
        emailTemplates.approval.subject !== originalEmailTemplates.approval.subject ||
        emailTemplates.approval.bodyText !== originalEmailTemplates.approval.bodyText ||
        emailTemplates.rejection.subject !== originalEmailTemplates.rejection.subject ||
        emailTemplates.rejection.bodyText !== originalEmailTemplates.rejection.bodyText ||
        emailTemplates.customerRegistration.subject !== originalEmailTemplates.customerRegistration.subject ||
        emailTemplates.customerRegistration.bodyText !== originalEmailTemplates.customerRegistration.bodyText;
      const vatChanged =
        vatSettings.autoApprove !== originalVatSettings.autoApprove ||
        vatSettings.defaultCountry !== originalVatSettings.defaultCountry;
      setHasChanges(notifChanged || templateChanged || vatChanged);
    }
  }, [notifications, originalSettings, emailTemplates, originalEmailTemplates, vatSettings, originalVatSettings]);

  const loadSettings = async () => {
    setIsLoading(true);
    try {
      const configData = await getConfiguration();

      if (configData && configData.notificationSettings) {
        setNotifications(configData.notificationSettings);
        setOriginalSettings(configData.notificationSettings);
        setConfigurationId(configData._id || null);
        const loadedTemplates = (configData as any).emailTemplates;
        if (loadedTemplates) {
          const merged: EmailTemplates = {
            approval: { ...DEFAULT_EMAIL_TEMPLATES.approval, ...loadedTemplates.approval },
            rejection: { ...DEFAULT_EMAIL_TEMPLATES.rejection, ...loadedTemplates.rejection },
            customerRegistration: { ...DEFAULT_EMAIL_TEMPLATES.customerRegistration, ...loadedTemplates.customerRegistration },
          };
          // Replace the old built-in wording on existing sites while preserving
          // any custom subject and body text the owner has written.
          if (merged.approval.subject === 'Wholesale Application Approved') {
            merged.approval.subject = DEFAULT_EMAIL_TEMPLATES.approval.subject;
          }
          merged.approval.bodyText = merged.approval.bodyText.replace(
            /your wholesale application has been <strong>approved<\/strong>/i,
            'your wholesale access has been <strong>approved</strong>',
          );
          if (merged.rejection.subject === 'Wholesale Application Status') {
            merged.rejection.subject = DEFAULT_EMAIL_TEMPLATES.rejection.subject;
          }
          if (merged.rejection.bodyText.startsWith('<p>Thank you for taking the time to apply for our wholesale program.')) {
            merged.rejection.bodyText = DEFAULT_EMAIL_TEMPLATES.rejection.bodyText;
          }
          setEmailTemplates(merged);
          setOriginalEmailTemplates(merged);
        }
        const loadedVat = { ...DEFAULT_VAT_SETTINGS, ...(configData as any).vatSettings };
        setVatSettings(loadedVat);
        setOriginalVatSettings(loadedVat);
      } else {
        setOriginalSettings({ ...notifications });
      }
    } catch {
      setSaveError('Failed to load settings. Using default values.');
      setOriginalSettings({ ...notifications });
    } finally {
      setIsLoading(false);
    }
  };

  const handleNotificationChange = (key: keyof NotificationSettings) => {
    setNotifications(prev => ({
      ...prev,
      [key]: !prev[key]
    }));

    setSuccess(null);
    setSaveError(null);

    if (errors[key]) {
      setErrors(prev => ({
        ...prev,
        [key]: ''
      }));
    }
  };

  const validateSettings = (): boolean => {
    const newErrors: ValidationErrors = {};

    const criticalNotifications = [
      notifications.customerRegistrations,
    ];

    if (!criticalNotifications.some(enabled => enabled)) {
      newErrors.critical = 'At least one critical notification must be enabled.';
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSave = async () => {
    setSuccess(null);
    setSaveError(null);

    if (!validateSettings()) {
      return;
    }

    setIsSaving(true);

    try {
      const configurationData: ConfigurationData = {
        notificationSettings: notifications,
        emailTemplates,
        vatSettings,
      };

      if (configurationId) {
        configurationData._id = configurationId;
      }

      const savedConfig = await saveConfiguration(configurationData);

      setOriginalSettings({ ...notifications });
      setOriginalEmailTemplates({ ...emailTemplates });
      setOriginalVatSettings({ ...vatSettings });
      setConfigurationId(savedConfig._id || configurationId);
      setSuccess('Settings saved successfully!');
      setHasChanges(false);

      setTimeout(() => setSuccess(null), 3000);

    } catch {
      setSaveError('Failed to save settings. Please try again.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleReset = () => {
    if (originalSettings) {
      setNotifications({ ...originalSettings });
      setEmailTemplates({ ...originalEmailTemplates });
      setVatSettings({ ...originalVatSettings });
      setErrors({});
      setSuccess(null);
      setSaveError(null);
    }
  };

  const notificationItems = [
    {
      key: 'customerRegistrations' as keyof NotificationSettings,
      label: 'Customer Registrations',
      description: 'Receive alerts for new wholesale customer sign-ups',
      critical: true
    },
    {
      key: 'approvalEmails' as keyof NotificationSettings,
      label: 'Approval Emails',
      description: 'Send an email when a site contact is approved for wholesale access',
      critical: false
    },
    {
      key: 'rejectionEmails' as keyof NotificationSettings,
      label: 'Rejection Emails',
      description: 'Send an email when wholesale access is revoked or an application is declined',
      critical: false
    },
  ];

  const QUILL_MODULES = {
    toolbar: [
      ['bold', 'italic', 'underline'],
      [{ list: 'ordered' }, { list: 'bullet' }],
      ['link'],
      ['clean'],
    ],
  };

  const templateSections: Array<{ key: keyof EmailTemplates; title: string; description: string; placeholder: string; hint: string }> = [
    {
      key: 'approval',
      title: 'Approval email',
      description: 'Sent to the contact when wholesale access is approved.',
      placeholder: 'Your Wholesale Access Is Approved',
      hint: 'The greeting (“Hello,”) and sign-off (“Best regards”) are added automatically.',
    },
    {
      key: 'rejection',
      title: 'Access update email',
      description: 'Sent when wholesale access is revoked or an application is declined.',
      placeholder: 'Wholesale Access Update',
      hint: 'The greeting (“Hello,”) and sign-off (“Best regards”) are added automatically.',
    },
    {
      key: 'customerRegistration',
      title: 'New application alert',
      description: 'Sent to you when someone submits a wholesale application.',
      placeholder: 'New Wholesale Application Received',
      hint: 'Applicant details are added to the end automatically.',
    },
  ];

  const updateVat = (changes: Partial<VatSettings>) => {
    setVatSettings(prev => ({ ...prev, ...changes }));
    setSuccess(null);
    setSaveError(null);
  };

  const updateTemplate = (key: keyof EmailTemplates, field: 'subject' | 'bodyText', value: string) =>
    setEmailTemplates(prev => ({ ...prev, [key]: { ...prev[key], [field]: value } }));

  const header = (
    <PageHeader
      breadcrumb="Wholesale › Settings"
      title="Settings"
      subtitle="Choose which emails the app sends and customize what they say."
      actions={!isLoading && (
        <>
          {hasChanges && <Badge tone="warning">Unsaved changes</Badge>}
          <Button variant="secondary" onClick={handleReset} disabled={!hasChanges || isSaving}>
            Discard changes
          </Button>
          <Button onClick={handleSave} disabled={!hasChanges} loading={isSaving}>
            {isSaving ? 'Saving…' : 'Save settings'}
          </Button>
        </>
      )}
    />
  );

  if (isLoading) {
    return (
      <Page>
        {header}
        <Card><LoadingBlock message="Loading settings…" /></Card>
      </Page>
    );
  }

  return (
    <Page>
      {header}

      {success && <Notice tone="success">{success}</Notice>}
      {saveError && <Notice tone="error">{saveError}</Notice>}
      {Object.keys(errors).length > 0 && (
        <Notice tone="warning" title="Please fix the following">
          <ul className={st.errorList}>
            {Object.values(errors).map((error, index) => <li key={index}>{error}</li>)}
          </ul>
        </Notice>
      )}

      <Card aria-label="Public pricing API">
        <Card.Header
          title="Public pricing API"
          subtitle="Use customer-specific prices in a custom catalogue through a trusted backend."
        />
        <div className={st.templateSection}>
          {wixAccessTokenError && <Notice tone="error">{wixAccessTokenError}</Notice>}
          {wixAccessToken && (
            <div className={st.apiKeyReveal}>
              <Text size="small" weight="bold">Wix app access token</Text>
              <code>{wixAccessToken}</code>
              <Button variant="secondary" size="small" onClick={handleCopyWixAccessToken}>Copy access token</Button>
              <Text size="small" secondary>
                Expires {wixAccessTokenExpiresAt ? new Date(wixAccessTokenExpiresAt).toLocaleString() : 'soon'}. Keep it in a trusted backend only.
              </Text>
            </div>
          )}
          <div className={st.apiKeyActions}>
            <Button variant="secondary" onClick={handleGenerateWixAccessToken} loading={wixAccessTokenLoading}>
              Generate access token
            </Button>
            <Button variant="secondary" onClick={openPublicPricingDocs}>API documentation</Button>
          </div>
        </div>
      </Card>

      <Card aria-label="Notifications">
        <Card.Header title="Email notifications" subtitle="Turn each email on or off." />
        <div className={st.toggleList}>
          {notificationItems.map((item) => (
            <div key={item.key} className={st.toggleRow} onClick={() => handleNotificationChange(item.key)}>
              <span className={st.toggleIcon}><DashIcons.Mail size={16} /></span>
              <span className={st.toggleText}>
                <span className={st.toggleLabel}>
                  {item.label}
                  {item.critical && <Badge tone="danger" dot={false}>Required</Badge>}
                </span>
                <Text size="small" secondary>{item.description}</Text>
              </span>
              <ToggleSwitch
                aria-label={item.label}
                checked={notifications[item.key]}
                onChange={() => handleNotificationChange(item.key)}
              />
            </div>
          ))}
        </div>
      </Card>

      <Card aria-label="VAT verification">
        <Card.Header
          title="VAT verification"
          subtitle="Optional. Approve EU businesses automatically when their VAT number is confirmed by the EU VIES service."
        />
        <div className={st.toggleList}>
          <div className={st.toggleRow} onClick={() => updateVat({ autoApprove: !vatSettings.autoApprove })}>
            <span className={st.toggleIcon}><DashIcons.CheckCircle size={16} /></span>
            <span className={st.toggleText}>
              <span className={st.toggleLabel}>Auto-approve verified VAT numbers</span>
              <Text size="small" secondary>
                Applications submitted from your site with a valid EU VAT number get wholesale access immediately, including outside business hours. Invalid, missing or unverifiable numbers stay pending for your review.
              </Text>
            </span>
            <ToggleSwitch
              aria-label="Auto-approve verified VAT numbers"
              checked={vatSettings.autoApprove}
              onChange={() => updateVat({ autoApprove: !vatSettings.autoApprove })}
            />
          </div>
        </div>
        {vatSettings.autoApprove && (
          <Box direction="vertical" gap="12px" style={{ padding: '0 20px 20px' }}>
            <FormField
              label="Default country"
              hint="Used when an applicant types a VAT number without a country prefix (e.g. 12345678901 instead of IT12345678901)."
            >
              <Select
                value={vatSettings.defaultCountry}
                onChange={(e) => updateVat({ defaultCountry: e.target.value })}
              >
                <option value="">None (require a country prefix)</option>
                {VAT_COUNTRIES.map(([code, name]) => (
                  <option key={code} value={code}>{name} ({code})</option>
                ))}
              </Select>
            </FormField>
            <Notice tone="info">
              Make sure the Tax ID field is shown on your wholesale application form. VIES confirms that a VAT number is registered, not that the applicant owns it, so each VAT number can auto-approve only one account. Check the company name VIES returns on each application.
            </Notice>
          </Box>
        )}
      </Card>

      <Card aria-label="Email templates">
        <Card.Header title="Email templates" subtitle="Customize the subject and message of each email." />
        <Accordion
          items={templateSections.map(section => ({
            title: (
              <span className={st.accordionTitle}>
                <span>{section.title}</span>
                <span className={st.accordionSub}>{section.description}</span>
              </span>
            ),
            children: (
              <Box direction="vertical" gap="16px">
                <FormField label="Subject line">
                  <Input
                    value={emailTemplates[section.key].subject}
                    onChange={(e) => updateTemplate(section.key, 'subject', e.target.value)}
                    placeholder={section.placeholder}
                  />
                </FormField>
                <FormField label="Message" hint={section.hint}>
                  <div className={st.editor}>
                    <ReactQuill
                      value={emailTemplates[section.key].bodyText}
                      onChange={(html) => updateTemplate(section.key, 'bodyText', html)}
                      theme="snow"
                      modules={QUILL_MODULES}
                    />
                  </div>
                </FormField>
              </Box>
            ),
          }))}
        />
      </Card>
    </Page>
  );
};
