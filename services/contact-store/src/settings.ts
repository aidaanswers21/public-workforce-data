import {
  buildOrganizationSpineInventory,
  buildTaxonomy,
  buildTitleRuleSet,
} from '@public-workforce/crawler-worker';
import { educationSupplierLabels } from '@public-workforce/sector-education';
import type { Taxonomy } from '@public-workforce/taxonomy';
import type { ContactImportSettings } from './import-contacts.js';

/**
 * The one place this service names a vertical.
 *
 * A supplier that also covers another kind of employer is added by listing its
 * labels here. The importer itself knows none of them.
 */
export function buildContactImportSettings(
  taxonomy: Taxonomy = buildTaxonomy(),
): ContactImportSettings {
  return {
    labels: educationSupplierLabels,
    states: buildOrganizationSpineInventory().states,
    vocabulary: taxonomy.forScope({ sectorCode: 'education', governmentLevelCode: null })
      .vocabulary,
    titleRules: (scope) => buildTitleRuleSet(taxonomy, scope),
  };
}
