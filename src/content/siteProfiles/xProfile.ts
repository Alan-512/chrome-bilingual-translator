export const X_POST_ROOT_SELECTOR = "article[data-testid='tweet'], [role='article']";
export const X_TWEET_TEXT_SELECTOR = "[data-testid='tweetText'], [dir='auto'].whitespace-pre-wrap.letterforms-chirp.wrap-anywhere";
export const X_PERMALINK_SELECTOR = "a[href*='/status/']";

export const X_ACTION_CHROME_SELECTOR = [
  "nav",
  "aside",
  "footer",
  "button",
  "[role='button']",
  "[role='menu']",
  "[role='navigation']",
  "[data-testid='reply']",
  "[data-testid='retweet']",
  "[data-testid='like']",
  "[data-testid='bookmark']",
  "[data-testid='share']",
  "time"
].join(", ");

