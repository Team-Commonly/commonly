import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
// The sections live in content/legal.json so the build can prerender these
// pages for crawlers from the same words (F396).
import legal from '../../content/legal.json';
// F787: a reading copy in Chinese, paragraph for paragraph. The English stays
// the binding text, and the page says so. The prerender stays English.
import legalZh from '../../content/legal.zh-CN.json';

/*
 * TASK-530 — public Privacy and Terms pages, linked from Google OAuth consent
 * and signup. Every factual claim cites its source in the PR body. Legal
 * wording is approved before the gate.
 */

interface LegalSection {
  heading: string;
  body: string[];
}

// Turns each commonly.me address in a paragraph into a mailto link.
// String.split with a capture group puts the matches at odd indexes.
const EMAIL_PATTERN = /([a-z]+@commonly\.me)/;
const linkEmails = (text: string): React.ReactNode[] =>
  text.split(EMAIL_PATTERN).map((part, index) => (index % 2 === 1
    ? <a key={index} href={`mailto:${part}`}>{part}</a>
    : part));

const LegalDocument: React.FC<{
  title: string;
  titleKey: string;
  zhTitleKey: string;
  sections: LegalSection[];
  zhSections: LegalSection[];
}> = ({ title, titleKey, zhTitleKey, sections, zhSections }) => {
  useDocumentTitle(titleKey);
  // These pages mount outside V2App, so they claim the v2 page canvas while
  // mounted, as /cli/authorize does. Without it App.css's legacy button rule
  // paints the language switch as a filled blue button.
  useEffect(() => {
    document.body.classList.add('v2-canvas');
    return () => {
      document.body.classList.remove('v2-canvas');
    };
  }, []);
  const { t, i18n } = useTranslation();
  const inChinese = (i18n.resolvedLanguage || i18n.language || '').startsWith('zh');
  const [english, setEnglish] = useState(false);
  const zh = inChinese && !english;
  const shown = zh ? zhSections : sections;
  return (
    <main className="v2-root v2-legal">
      <article className="v2-legal__doc" lang={zh ? 'zh-CN' : 'en'}>
        <a className="v2-legal__home" href="/">Commonly</a>
        <h1 className="v2-legal__title">{zh ? t(zhTitleKey) : title}</h1>
        {inChinese && (
          <p className="v2-legal__translation" lang="zh-CN">
            {zh ? t('legal.translationNote') : t('legal.englishNote')}
            {' '}
            <button type="button" className="v2-legal__switch" onClick={() => setEnglish(!english)}>
              {zh ? t('legal.readEnglish') : t('legal.readChinese')}
            </button>
          </p>
        )}
        {shown.map((section) => (
          <section key={section.heading} className="v2-legal__section">
            <h2>{section.heading}</h2>
            {section.body.map((paragraph, index) => (
              // eslint-disable-next-line react/no-array-index-key
              <p key={index}>{linkEmails(paragraph)}</p>
            ))}
          </section>
        ))}
      </article>
    </main>
  );
};

export const V2PrivacyPage: React.FC = () => (
  <LegalDocument
    title="Privacy"
    titleKey="pageTitle.privacy"
    zhTitleKey="legal.privacyTitle"
    sections={legal.privacy as LegalSection[]}
    zhSections={legalZh.privacy as LegalSection[]}
  />
);

export const V2TermsPage: React.FC = () => (
  <LegalDocument
    title="Terms"
    titleKey="pageTitle.terms"
    zhTitleKey="legal.termsTitle"
    sections={legal.terms as LegalSection[]}
    zhSections={legalZh.terms as LegalSection[]}
  />
);
