import { instanceSettingsApi } from "../../api/instanceSettings";
import { queryKeys } from "../queryKeys";
import { staticQuery } from "./timing";

export const instanceGeneralSettingsOptions = staticQuery(
  () => queryKeys.instance.generalSettings,
  () => instanceSettingsApi.getGeneral(),
);

export const instanceProfileSettingsOptions = staticQuery(
  () => queryKeys.instance.profileSettings,
  () => instanceSettingsApi.getProfile(),
);

export const instanceShortcutSettingsOptions = staticQuery(
  () => queryKeys.instance.shortcutSettings,
  () => instanceSettingsApi.getShortcuts(),
);

export const instanceNotificationSettingsOptions = staticQuery(
  () => queryKeys.instance.notificationSettings,
  () => instanceSettingsApi.getNotifications(),
);

export const instanceBrowserSettingsOptions = staticQuery(
  () => queryKeys.instance.browserSettings,
  () => instanceSettingsApi.getBrowser(),
);

export const instanceProductAnalyticsOptions = staticQuery(
  () => queryKeys.instance.productAnalyticsSettings,
  () => instanceSettingsApi.getProductAnalytics(),
);
