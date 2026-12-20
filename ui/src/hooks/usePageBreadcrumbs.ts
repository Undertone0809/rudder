import { useEffect } from "react";
import type { Breadcrumb } from "../context/BreadcrumbContext";
import type { TranslationKey } from "../i18n/locales/en";

export function useSingleBreadcrumb(setBreadcrumbs: (crumbs: Breadcrumb[]) => void, label: string) {
  useEffect(() => {
    setBreadcrumbs([{ label }]);
  }, [setBreadcrumbs, label]);
}

export function useSettingsBreadcrumb(
  setBreadcrumbs: (crumbs: Breadcrumb[]) => void,
  t: (key: TranslationKey) => string,
  section: TranslationKey,
) {
  useEffect(() => {
    setBreadcrumbs([
      { label: t("common.systemSettings") },
      { label: t(section) },
    ]);
  }, [setBreadcrumbs, t, section]);
}
