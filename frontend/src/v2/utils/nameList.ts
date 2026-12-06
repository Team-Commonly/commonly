// "A, B and C" in the reader's language ("A、B 和 C" in Chinese). Intl.ListFormat
// is in every browser we support but not in this TS lib; an engine without it,
// or a locale it doesn't know, gets a comma list.
export const nameList = (labels: string[], language: string): string => {
  if (labels.length <= 1) return labels[0] || '';
  const { ListFormat } = Intl as unknown as {
    ListFormat?: new (locale: string, options: { style: string; type: string }) => { format: (list: string[]) => string };
  };
  try {
    if (ListFormat) return new ListFormat(language, { style: 'long', type: 'conjunction' }).format(labels);
  } catch { /* an unknown locale: fall through */ }
  return labels.join(', ');
};

export default nameList;
