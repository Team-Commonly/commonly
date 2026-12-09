import React from 'react';
import { splitBareLinks } from '../utils/bareLinks';

/**
 * F733: plain text whose bare links open, for a surface that renders no
 * markdown (a decision option's description). What counts as a link, and where
 * it opens, is utils/bareLinks.ts: http(s) URLs, and `github.com/...` and
 * `www.` hosts written without a scheme, which open over https.
 */
const V2LinkifiedText: React.FC<{ text: string }> = ({ text }) => (
  <>
    {splitBareLinks(text).map((segment, index) => (segment.href
      // eslint-disable-next-line react/no-array-index-key
      ? <a key={index} className="v2-inline-link" href={segment.href} target="_blank" rel="noopener noreferrer">{segment.text}</a>
      // eslint-disable-next-line react/no-array-index-key
      : <React.Fragment key={index}>{segment.text}</React.Fragment>))}
  </>
);

export default V2LinkifiedText;
