// Which build of the space a page and the Worker are, so a page that was opened BEFORE a deploy knows it is old.
//
// A page is the JavaScript it was opened with, and it stays open across a deploy: it goes on drawing what it knew and posting to a Worker whose answers and rules have moved on. That is how a reply box
// that was built for email (and a card that spoke of Telegram) went on being drawn over a text chat the Worker had begun to answer, with every press posted to the new Worker. The build writes one
// id into both halves (vite.config.ts, `define`), the Worker puts it on every response (`x-space-build`), and the page compares what it reads with the id it carries (src/client/api.ts): when they
// differ the page says so and sends nothing more until it is reloaded.
//
// Where no id was written (the unit tests, which run the sources without a build) there is nothing to compare, and nothing is ever old.

declare const __SPACE_BUILD__: string | undefined

/** The header every response of the Worker carries, naming the build it is. */
export const BUILD_HEADER = 'x-space-build'

/** This build's id, or '' where there is none (a test run, which has no build). */
export const buildId = (): string => (typeof __SPACE_BUILD__ === 'string' ? __SPACE_BUILD__ : '')

/** The words a page says when it has found it is old; one place, for the banner and for the write it refuses. */
export const OUT_OF_DATE_WORDS = 'The space was updated since this page was opened. Reload the page to use the new version.'

/** Whether the build a response names is another than this one: both must be known (a response with no header, or a page with no id, is never old). */
export const isOtherBuild = (served: string | null, own: string = buildId()): boolean =>
  served !== null && served !== '' && own !== '' && served !== own
