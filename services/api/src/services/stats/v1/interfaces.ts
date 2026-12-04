import { z } from "zod";

export const StatsDataSchema = z.object({
  releaseSizes: z.array(
    z.object({
      version: z.string(),
      size_mb: z.number(),
      released_on: z.string()
    })
  ),
  phpVersions: z.array(
    z.object({
      version: z.string(),
      php_version: z.string(),
      released_on: z.string()
    })
  ),
  patchesPerRelease: z.array(
    z.object({ version_line: z.string(), patch_count: z.number() })
  ),
  releasesPerYear: z.array(
    z.object({ year: z.string(), release_count: z.number() })
  )
});

export type StatsData = z.infer<typeof StatsDataSchema>;
