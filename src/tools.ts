import { gscTools } from "./adapters/gsc.js";
import { githubTools } from "./adapters/github.js";
import { instagramTools } from "./adapters/instagram.js";
import { linkedinTools } from "./adapters/linkedin.js";
import { redditTools } from "./adapters/reddit.js";
import { xTools } from "./adapters/x.js";
import { youtubeTools } from "./adapters/youtube.js";
import { approvalTools } from "./approval-tools.js";
import { statusTools } from "./status.js";
import type { ToolDef } from "./types.js";

export const ALL_TOOLS: ToolDef[] = [
  ...statusTools,
  ...approvalTools,
  ...gscTools,
  ...youtubeTools,
  ...instagramTools,
  ...linkedinTools,
  ...xTools,
  ...redditTools,
  ...githubTools,
];
