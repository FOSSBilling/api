import {
  requireActiveAuth,
  requireIdentitySync,
  requireUser
} from "../middleware";
import { getAuth } from "../../../../lib/auth/index";
import { getExtensionsDb } from "../../../../lib/db";
import { createRoute, z } from "@hono/zod-openapi";
import { errorBody, statusFromErrorCode } from "./errors";
import {
  ActiveAccountRequiredResponse,
  authErrorResponses,
  errorResponse
} from "../schemas/common";
import {
  GithubIdentitySchema,
  UserIdentityInputSchema,
  UserProfileUpdateSchema,
  UserSchema
} from "../schemas/users";
import { UsersDatabase } from "../db/users";
import { ExtensionsV2App } from "./app";

function toUserResponse(user: {
  displayName: string | null;
  isModerator: boolean;
  githubLinked: boolean;
  deletedAt: string | null;
}) {
  return {
    display_name: user.displayName,
    is_moderator: user.isModerator,
    github_linked: user.githubLinked,
    active: user.deletedAt === null
  };
}

export function registerAccountRoutes(app: ExtensionsV2App): void {
  const syncIdentityRoute = createRoute({
    method: "put",
    path: "/users/me/identity",
    tags: ["Users"],
    summary: "Synchronize the caller's OIDC identity projection",
    security: [{ Bearer: [] }],
    middleware: [requireIdentitySync()] as const,
    request: {
      body: {
        content: { "application/json": { schema: UserIdentityInputSchema } }
      }
    },
    responses: {
      200: {
        content: {
          "application/json": { schema: z.object({ result: UserSchema }) }
        },
        description: "Identity projection synchronized"
      },
      400: errorResponse("Request body could not be read"),
      ...authErrorResponses(),
      403: {
        ...ActiveAccountRequiredResponse,
        description: "Identity synchronization requires a trusted assertion"
      },
      422: errorResponse("Identity payload failed validation"),
      500: errorResponse("Database error")
    }
  });

  app.openapi(syncIdentityRoute, async (c) => {
    // requireIdentitySync verified a dedicated service assertion and the
    // digest of the exact body validated here. Authorization stays API-owned.
    const auth = getAuth(c);
    const body = c.req.valid("json");
    const users = new UsersDatabase(getExtensionsDb(c.env.DB_EXTENSIONS));
    const result = await users.syncIdentity(auth.userId, {
      name: body.name,
      email: body.email,
      emailVerified: body.email_verified,
      picture: body.picture,
      githubLogin: body.github_login,
      githubOrgs: body.github_orgs,
      githubOrgsExpiresAt: body.github_orgs_expires_at
    });
    if (result.error || !result.data) {
      return c.json(errorBody(result.error, "Unable to sync identity"), 500);
    }
    return c.json({ result: toUserResponse(result.data) }, 200);
  });

  const getUserRoute = createRoute({
    method: "get",
    path: "/users/me",
    tags: ["Users"],
    summary: "Get the caller's account projection",
    security: [{ Bearer: [] }],
    middleware: [requireUser()] as const,
    responses: {
      200: {
        content: {
          "application/json": { schema: z.object({ result: UserSchema }) }
        },
        description: "The caller's account projection, including active status"
      },
      401: errorResponse("Missing or invalid bearer token"),
      403: errorResponse("Machine tokens are not accepted on this route"),
      404: errorResponse("Account does not exist"),
      500: errorResponse("Database error")
    }
  });

  app.openapi(getUserRoute, async (c) => {
    const auth = getAuth(c);
    const users = new UsersDatabase(getExtensionsDb(c.env.DB_EXTENSIONS));
    const result = await users.get(auth.userId);
    if (result.error && result.error.code !== "NOT_FOUND") {
      return c.json(
        {
          error: {
            message: result.error.message,
            code: result.error.code ?? "DATABASE_ERROR"
          }
        },
        500
      );
    }
    if (!result.data) {
      return c.json(
        { error: { message: "User not found", code: "NOT_FOUND" } },
        404
      );
    }
    return c.json({ result: toUserResponse(result.data) }, 200);
  });

  const getGithubIdentityRoute = createRoute({
    method: "get",
    path: "/users/me/github",
    tags: ["Users"],
    summary: "Get the caller's linked GitHub identity",
    security: [{ Bearer: [] }],
    middleware: [requireActiveAuth()] as const,
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({ result: GithubIdentitySchema })
          }
        },
        description:
          "The caller's linked GitHub login and stored organization snapshot"
      },
      ...authErrorResponses(),
      500: errorResponse("Database error")
    }
  });

  app.openapi(getGithubIdentityRoute, async (c) => {
    const users = new UsersDatabase(getExtensionsDb(c.env.DB_EXTENSIONS));
    const result = await users.getGithubIdentity(getAuth(c).userId);
    if (result.error || !result.data) {
      return c.json(
        errorBody(result.error, "Unable to load GitHub identity"),
        500
      );
    }

    const { githubLogin, githubOrgs, githubOrgsAvailable } = result.data;
    const login = githubLogin?.trim() ? githubLogin : null;
    c.header("Cache-Control", "private, no-store");
    return c.json(
      {
        result: {
          github_login: login,
          github_orgs: login && githubOrgsAvailable ? githubOrgs : null
        }
      },
      200
    );
  });

  const updateProfileRoute = createRoute({
    method: "patch",
    path: "/users/me",
    tags: ["Users"],
    summary: "Update the caller's personal profile",
    security: [{ Bearer: [] }],
    middleware: [requireActiveAuth()] as const,
    request: {
      body: {
        content: { "application/json": { schema: UserProfileUpdateSchema } }
      }
    },
    responses: {
      200: {
        content: {
          "application/json": { schema: z.object({ result: UserSchema }) }
        },
        description: "Profile updated (full account projection)"
      },
      ...authErrorResponses(),
      404: errorResponse("Account does not exist or has been deleted"),
      500: errorResponse("Database error")
    }
  });

  app.openapi(updateProfileRoute, async (c) => {
    const auth = getAuth(c);
    const body = c.req.valid("json");
    const extDb = getExtensionsDb(c.env.DB_EXTENSIONS);
    const users = new UsersDatabase(extDb);
    // No existence pre-check: updateDisplayName's WHERE already carries
    // `deleted_at IS NULL` and reports the same NOT_FOUND on zero rows,
    // and RETURNING hands back the full updated projection - no follow-up
    // read of the row this request just wrote.
    const result = await users.updateDisplayName(
      auth.userId,
      body.display_name
    );
    if (result.error || !result.data) {
      return c.json(
        errorBody(result.error, "Unable to update profile"),
        statusFromErrorCode(result.error?.code, false)
      );
    }
    return c.json({ result: toUserResponse(result.data) }, 200);
  });

  const deleteUserRoute = createRoute({
    method: "delete",
    path: "/users/me",
    tags: ["Users"],
    summary: "Delete the caller's account and tombstone its user row",
    security: [{ Bearer: [] }],
    middleware: [requireUser()] as const,
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({ result: z.object({ deleted: z.literal(true) }) })
          }
        },
        description: "Account deleted"
      },
      401: errorResponse("Missing or invalid bearer token"),
      403: errorResponse("Machine tokens are not accepted on this route"),
      404: errorResponse("Account does not exist"),
      409: errorResponse("Account still owns protected domain records"),
      500: errorResponse("Database error")
    }
  });

  app.openapi(deleteUserRoute, async (c) => {
    const auth = getAuth(c);
    const users = new UsersDatabase(getExtensionsDb(c.env.DB_EXTENSIONS));
    const result = await users.deleteAccount(auth.userId);
    if (result.error || !result.data) {
      return c.json(
        errorBody(result.error, "Unable to delete account"),
        statusFromErrorCode(result.error?.code)
      );
    }
    return c.json({ result: result.data }, 200);
  });
}
