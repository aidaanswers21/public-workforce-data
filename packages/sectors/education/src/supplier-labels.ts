/** What a supplied file's own label for a kind of employer means here. */
export interface SupplierLabel {
  /** As the file writes it. Compared without regard to case. */
  label: string;
  organizationTypeCode: string;
  sectorCode: string;
  /** Null where the label does not say. The level is a fact about one body. */
  governmentLevelCode: string | null;
}

/**
 * The `vertical` values seen in supplied contact files.
 *
 * In a "K-12" row the organization is the district and the unit is the school,
 * so the label names the district type. A label that is not listed is refused
 * by the importer rather than guessed at.
 */
export const educationSupplierLabels: readonly SupplierLabel[] = [
  {
    label: 'K-12',
    organizationTypeCode: 'school_district',
    sectorCode: 'education',
    governmentLevelCode: null,
  },
  {
    label: 'Higher Ed',
    organizationTypeCode: 'college_university',
    sectorCode: 'education',
    governmentLevelCode: null,
  },
];
