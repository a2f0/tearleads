export interface DocumentRow {
  id: string;
  fields: Record<string, string>;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
  updatedByPeer: string | null;
  createdByPeer: string | null;
  fieldEditors: Record<string, string | null>;
}

export interface DocumentRowSummary {
  id: string;
  fields: Readonly<Record<string, string>>;
}
