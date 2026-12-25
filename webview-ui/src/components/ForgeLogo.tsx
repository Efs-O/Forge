import React from 'react';

/** The Forge chip, from assets/icon.svg. */
export const ChipShapes = (): React.ReactElement => (
  <>
    <rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" />
    <rect x="9" y="4" width="1.5" height="3" rx="0.5" fill="currentColor" />
    <rect x="13.5" y="4" width="1.5" height="3" rx="0.5" fill="currentColor" />
    <rect x="9" y="17" width="1.5" height="3" rx="0.5" fill="currentColor" />
    <rect x="13.5" y="17" width="1.5" height="3" rx="0.5" fill="currentColor" />
    <rect x="4" y="9" width="3" height="1.5" rx="0.5" fill="currentColor" />
    <rect x="4" y="13.5" width="3" height="1.5" rx="0.5" fill="currentColor" />
    <rect x="17" y="9" width="3" height="1.5" rx="0.5" fill="currentColor" />
    <rect x="17" y="13.5" width="3" height="1.5" rx="0.5" fill="currentColor" />
  </>
);

/** FORGE in Outfit Medium (SIL OFL, the font in vendor/strata-monitor), 12 units tall: y 6 to 18. */
const LETTERS = [
  'M30 18V6H31.97V18ZM31.35 12.86V11.06H37.46V12.86ZM31.35 7.8V6H37.75V7.8Z',
  'M47.14 18.17Q45.86 18.17 44.74 17.69Q43.63 17.21 42.79 16.36Q41.95 15.51 41.48 14.39Q41.01 13.27 41.01 11.98Q41.01 10.7 41.48 9.58Q41.95 8.47 42.78 7.62Q43.61 6.77 44.72 6.3Q45.82 5.83 47.11 5.83Q48.39 5.83 49.5 6.3Q50.61 6.77 51.45 7.62Q52.29 8.47 52.76 9.59Q53.23 10.71 53.23 12Q53.23 13.29 52.76 14.41Q52.29 15.53 51.45 16.37Q50.62 17.21 49.52 17.69Q48.41 18.17 47.14 18.17ZM47.11 16.29Q48.33 16.29 49.24 15.74Q50.16 15.19 50.68 14.22Q51.21 13.25 51.21 11.98Q51.21 11.04 50.91 10.26Q50.61 9.48 50.06 8.91Q49.51 8.33 48.76 8.02Q48.02 7.71 47.11 7.71Q45.91 7.71 44.99 8.25Q44.07 8.79 43.55 9.75Q43.03 10.71 43.03 11.98Q43.03 12.93 43.33 13.72Q43.63 14.52 44.17 15.09Q44.71 15.65 45.46 15.97Q46.22 16.29 47.11 16.29Z',
  'M58.51 12.91V11.28H61.54Q62.45 11.28 62.96 10.81Q63.46 10.34 63.46 9.5Q63.46 8.74 62.97 8.23Q62.47 7.71 61.56 7.71H58.51V6H61.65Q62.78 6 63.63 6.45Q64.49 6.91 64.96 7.69Q65.43 8.47 65.43 9.46Q65.43 10.51 64.96 11.28Q64.49 12.05 63.63 12.48Q62.78 12.91 61.65 12.91ZM57.15 18V6H59.13V18ZM63.74 18 59.54 12.79 61.37 12.12 66.22 18Z',
  'M75.26 18.17Q74.02 18.17 72.93 17.69Q71.83 17.21 71.01 16.36Q70.18 15.51 69.71 14.39Q69.24 13.27 69.24 11.98Q69.24 10.7 69.71 9.58Q70.18 8.47 71.01 7.62Q71.85 6.77 72.97 6.3Q74.09 5.83 75.39 5.83Q76.82 5.83 78.03 6.38Q79.25 6.93 80.07 7.94L78.74 9.27Q78.21 8.52 77.31 8.12Q76.42 7.71 75.39 7.71Q74.16 7.71 73.23 8.25Q72.29 8.79 71.78 9.75Q71.26 10.71 71.26 11.98Q71.26 13.25 71.79 14.22Q72.31 15.19 73.2 15.74Q74.09 16.29 75.22 16.29Q76.42 16.29 77.29 15.85Q78.15 15.41 78.62 14.55Q79.08 13.68 79.08 12.41L80.31 13.3H75.19V11.5H81.12V11.78Q81.12 13.92 80.36 15.34Q79.59 16.77 78.27 17.47Q76.95 18.17 75.26 18.17Z',
  'M84.99 18V6H86.97V18ZM86.35 18V16.2H93.07V18ZM86.35 12.74V11.01H92.49V12.74ZM86.35 7.8V6H92.98V7.8Z',
];

/**
 * The chip and the word FORGE as one drawing. As a picture beside text the two could not stay
 * level: the browser moves text to whole screen pixels and a picture not, so the gap changed
 * with the zoom and the place on screen. Here both are centred on y = 12.
 */
export const ForgeLogo = (): React.ReactElement => (
  <svg id="forge-logo" viewBox="0 0 94 24" role="img" aria-label="Forge" fill="currentColor">
    <g id="forge-mark">
      <ChipShapes />
    </g>
    <path id="forge-wordmark" d={LETTERS.join('')} />
  </svg>
);
