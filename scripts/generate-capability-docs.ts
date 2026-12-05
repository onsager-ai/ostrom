import { writeFileSync } from "node:fs";

import { renderCapabilityReferenceMarkdown } from "../src/platform/capabilities.ts";

writeFileSync(new URL("../docs/platform-capabilities.md", import.meta.url), renderCapabilityReferenceMarkdown());
