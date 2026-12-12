import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import fastifyRateLimit, {
  type FastifyRateLimitStore,
} from "@fastify/rate-limit";
import type { FastifyPluginAsync } from "fastify";
import type { FastifyZodOpenApiTypeProvider } from "fastify-zod-openapi";
import { assertAuthenticated } from "api/authenticated.js";
import { withRoles, withTags } from "api/components/index.js";
import { getAllVotingLeads } from "api/functions/organizations.js";
import {
  authorityStatus,
  deadlinePassed,
  fundingVoteStatusTimeoutMs,
  getVoteAuthority,
  listFundingVotes,
  notifyFundingVote,
  presentFundingVote,
  readFundingVote,
  replacementVoteIdFor,
  saveFundingVote,
  type StoredFundingVote,
} from "api/functions/fundingVotes.js";
import { isAtLimit } from "api/functions/rateLimit.js";
import { getUserIdentifier } from "api/plugins/auth.js";
import {
  BaseError,
  UnauthorizedError,
  ValidationError,
} from "common/errors/index.js";
import { AppRoles } from "common/roles.js";
import {
  fundingVoteCommitment,
  fundingVoteCreate,
  fundingVoteId,
  fundingVoteOrganizationId,
  fundingVoteRegistration,
  fundingVoteTesterId,
  fundingVoteTesterPrefix,
  type FundingVoteOrganizationId,
  type FundingVoteOrganizationOption,
} from "common/types/fundingVote.js";

const manager = AppRoles.FUNDING_VOTE_MANAGER;
const voteStatusConcurrency = 8;
const schema = <T extends object>(roles: AppRoles[], fields: T) =>
  withRoles(roles, withTags(["Funding Votes"], fields), {
    disableApiKeyAuth: true,
  });
const email = (name: string) =>
  (name.includes("@") ? name : `${name}@illinois.edu`).toLowerCase();

class RateLimitExceededError extends BaseError<"RateLimitExceededError"> {
  constructor() {
    super({
      name: "RateLimitExceededError",
      id: 409,
      message: "Rate limit exceeded.",
      httpStatusCode: 429,
    });
  }
}

const voteRoutes: FastifyPluginAsync = async (fastify) => {
  if (!getVoteAuthority() || !process.env.FUNDING_VOTE_CORE_TABLE) {
    return;
  }
  const router = fastify.withTypeProvider<FastifyZodOpenApiTypeProvider>();
  // Keep the same Redis key and fixed window across every voting route.
  class VotingRateLimitStore implements FastifyRateLimitStore {
    incr: FastifyRateLimitStore["incr"] = (
      userIdentifier,
      callback,
      timeWindow,
      limit,
    ) => {
      void isAtLimit({
        redisClient: fastify.redisClient,
        rateLimitIdentifier: "fundingVotes",
        duration: timeWindow / 1000,
        limit,
        userIdentifier,
      }).then(({ limited, resetTime, used }) => {
        callback(null, {
          current: limited ? limit + 1 : used,
          ttl: Math.max(0, resetTime - Math.floor(Date.now() / 1000)) * 1000,
        });
      }, callback);
    };

    child() {
      return this;
    }
  }
  await router.register(fastifyRateLimit, {
    global: true,
    hook: "preHandler",
    max: 20,
    timeWindow: 30_000,
    store: VotingRateLimitStore,
    keyGenerator(request) {
      const identifier = getUserIdentifier(request);
      if (!identifier) {
        throw new ValidationError({
          message: "Could not find user identifier.",
        });
      }
      return identifier;
    },
    errorResponseBuilder: () => new RateLimitExceededError(),
  });
  const db = fastify.dynamoClient;
  const voteDb = process.env.FUNDING_VOTE_REGION
    ? new DynamoDBClient({ region: process.env.FUNDING_VOTE_REGION })
    : db;
  if (voteDb !== db) {
    fastify.addHook("onClose", (_instance, done) => {
      voteDb.destroy();
      done();
    });
  }

  const getLeads = () =>
    getAllVotingLeads({ dynamoClient: db, logger: fastify.log });
  const testerEmail =
    process.env.FUNDING_VOTE_TESTER_EMAIL?.trim().toLowerCase();
  const tester =
    fastify.runEnvironment === "dev" && testerEmail
      ? fundingVoteTesterId.safeParse(
          `${fundingVoteTesterPrefix}${testerEmail}`,
        ).data
      : undefined;
  const eligibleFor = (
    vote: StoredFundingVote,
    eligible: Set<FundingVoteOrganizationId>,
  ) => vote.organizations.filter((org) => eligible.has(org));
  type Leads = Awaited<ReturnType<typeof getLeads>>;
  const availableOrganizations = (leads: Leads) => {
    const organizations = new Set<FundingVoteOrganizationId>(
      leads.map((lead) => lead.orgId),
    );
    if (tester) {
      organizations.add(tester);
    }
    return organizations;
  };
  const leadOrganizations = (leads: Leads, username: string) => {
    const userEmail = email(username);
    const organizations = new Set<FundingVoteOrganizationId>(
      leads
        .filter((lead) => email(lead.username) === userEmail)
        .map((lead) => lead.orgId),
    );
    if (tester && userEmail === testerEmail) {
      organizations.add(tester);
    }
    return organizations;
  };
  const eligibleForUser = async (username: string) =>
    leadOrganizations(await getLeads(), username);

  router.get(
    "/eligible-organizations",
    { schema: schema([manager], {}), onRequest: fastify.authorizeFromSchema },
    assertAuthenticated(async (request, reply) => {
      const leads = await getLeads();
      const represented = leadOrganizations(leads, request.username);
      const options: FundingVoteOrganizationOption[] = [
        ...availableOrganizations(leads),
      ].map((orgId) => ({ orgId, canRepresent: represented.has(orgId) }));
      return reply.send(options);
    }),
  );

  router.get(
    "",
    { schema: schema([], {}), onRequest: fastify.authorizeFromSchema },
    assertAuthenticated(async (request, reply) => {
      const [votes, eligible] = await Promise.all([
        listFundingVotes(voteDb),
        eligibleForUser(request.username),
      ]);
      const visible = votes.filter(
        (vote) =>
          request.userRoles.has(manager) ||
          eligibleFor(vote, eligible).length > 0,
      );
      const summaries: Awaited<ReturnType<typeof presentFundingVote>>[] = [];
      const signal = AbortSignal.timeout(fundingVoteStatusTimeoutMs);
      let next = 0;
      await Promise.all(
        Array.from(
          { length: Math.min(visible.length, voteStatusConcurrency) },
          async () => {
            while (next < visible.length) {
              const index = next++;
              const vote = visible[index];
              summaries[index] = await presentFundingVote(
                vote,
                eligibleFor(vote, eligible),
                signal,
              );
            }
          },
        ),
      );
      const unavailable = summaries.filter(
        (vote) => vote.stage === "unavailable",
      ).length;
      if (unavailable > 0) {
        request.log.warn(
          { unavailable },
          "Could not read all funding vote statuses.",
        );
      }
      return reply.send(summaries);
    }),
  );

  router.get(
    "/:voteId",
    {
      schema: schema([], { params: fundingVoteId }),
      onRequest: fastify.authorizeFromSchema,
    },
    assertAuthenticated(async (request, reply) => {
      const [vote, eligible] = await Promise.all([
        readFundingVote(voteDb, request.params.voteId),
        eligibleForUser(request.username),
      ]);
      if (
        !vote ||
        (!request.userRoles.has(manager) &&
          eligibleFor(vote, eligible).length === 0)
      ) {
        return reply.code(404).send({ message: "Vote not found." });
      }
      return reply.send(
        await presentFundingVote(vote, eligibleFor(vote, eligible)),
      );
    }),
  );

  router.post(
    "",
    {
      schema: schema([manager], { body: fundingVoteCreate }),
      onRequest: fastify.authorizeFromSchema,
    },
    assertAuthenticated(async (request, reply) => {
      const { voteId: requestedId, title, rule, deadline } = request.body;
      const voteId = requestedId?.toLowerCase() ?? randomUUID();
      // Organization order is used for retries and the proposal fingerprint.
      const organizations = [...request.body.organizations].sort(
        (first, second) => (first < second ? -1 : Number(first > second)),
      );
      const description = request.body.description || undefined;
      const alreadyCreated = async (existing?: StoredFundingVote) => {
        if (
          existing &&
          existing.createdBy === request.username &&
          existing.title === title &&
          existing.description === description &&
          existing.deadline === deadline &&
          isDeepStrictEqual(existing.rule, rule) &&
          isDeepStrictEqual(existing.organizations, organizations)
        ) {
          return reply.send(await presentFundingVote(existing, []));
        }
        return reply.code(409).send({
          message:
            "This vote was already submitted with different details. Refresh the list before creating another vote.",
        });
      };
      if (requestedId) {
        const existing = await readFundingVote(voteDb, voteId);
        if (existing) {
          return alreadyCreated(existing);
        }
      }
      if (deadlinePassed(deadline)) {
        return reply.code(400).send({ message: "Choose a future cutoff." });
      }
      const available = availableOrganizations(await getLeads());
      if (organizations.some((orgId) => !available.has(orgId))) {
        return reply.code(409).send({
          message:
            "A selected organization is no longer eligible. Reopen the form to refresh the list.",
        });
      }
      const vote: StoredFundingVote = {
        voteId,
        authorityId: randomUUID(),
        title,
        description,
        createdBy: request.username,
        createdAt: new Date().toISOString(),
        deadline,
        rule,
        organizations,
        commitments: {},
        revision: 0,
        phase: "registration",
      };
      if (!(await saveFundingVote(voteDb, vote))) {
        return alreadyCreated(await readFundingVote(voteDb, voteId));
      }
      return reply.code(201).send(await presentFundingVote(vote, []));
    }),
  );

  router.put(
    "/:voteId/registration",
    {
      schema: schema([], {
        params: fundingVoteId,
        body: fundingVoteRegistration,
      }),
      onRequest: fastify.authorizeFromSchema,
    },
    assertAuthenticated(async (request, reply) => {
      const { orgId, commitment, authorityId } = request.body;
      const eligible = await eligibleForUser(request.username);
      if (!eligible.has(orgId)) {
        throw new UnauthorizedError({
          message: "This account cannot represent the organization.",
        });
      }
      for (let attempt = 0; attempt < 6; attempt++) {
        const vote = await readFundingVote(voteDb, request.params.voteId);
        if (!vote || !vote.organizations.includes(orgId)) {
          return reply.code(404).send({ message: "Vote not found." });
        }
        if (vote.authorityId !== authorityId) {
          return reply.code(409).send({
            message: "This vote has changed. Refresh the page to register.",
          });
        }
        if (vote.commitments[orgId] === commitment) {
          return reply.send(
            await presentFundingVote(vote, eligibleFor(vote, eligible)),
          );
        }
        if (
          vote.phase !== "registration" ||
          deadlinePassed(vote.deadline) ||
          vote.commitments[orgId] ||
          Object.values(vote.commitments).includes(commitment)
        ) {
          return reply.code(409).send({
            message:
              "The roster is locked or this credential has already been registered.",
          });
        }
        const updated = {
          ...vote,
          revision: vote.revision + 1,
          commitments: { ...vote.commitments, [orgId]: commitment },
        };
        if (await saveFundingVote(voteDb, updated, vote.revision)) {
          return reply.send(
            await presentFundingVote(updated, eligibleFor(updated, eligible)),
          );
        }
      }
      return reply
        .code(409)
        .send({ message: "Registration changed. Please retry." });
    }),
  );

  router.delete(
    "/:voteId/registration/:orgId",
    {
      schema: schema([manager], {
        params: fundingVoteId.extend({ orgId: fundingVoteOrganizationId }),
      }),
      onRequest: fastify.authorizeFromSchema,
    },
    assertAuthenticated(async (request, reply) => {
      const { voteId, orgId } = request.params;
      for (let attempt = 0; attempt < 6; attempt++) {
        const vote = await readFundingVote(voteDb, voteId);
        if (!vote || !vote.organizations.includes(orgId)) {
          return reply.code(404).send({ message: "Vote not found." });
        }
        if (vote.phase !== "registration" || deadlinePassed(vote.deadline)) {
          return reply
            .code(409)
            .send({ message: "The credential roster is locked." });
        }
        const commitments = { ...vote.commitments };
        delete commitments[orgId];
        const updated = { ...vote, commitments, revision: vote.revision + 1 };
        if (await saveFundingVote(voteDb, updated, vote.revision)) {
          const eligible = await eligibleForUser(request.username);
          return reply.send(
            await presentFundingVote(updated, eligibleFor(updated, eligible)),
          );
        }
      }
      return reply
        .code(409)
        .send({ message: "Registration changed. Please retry." });
    }),
  );

  router.post(
    "/:voteId/open",
    {
      schema: schema([manager], { params: fundingVoteId }),
      onRequest: fastify.authorizeFromSchema,
    },
    assertAuthenticated(async (request, reply) => {
      for (let attempt = 0; attempt < 6; attempt++) {
        const vote = await readFundingVote(voteDb, request.params.voteId);
        if (!vote) {
          return reply.code(404).send({ message: "Vote not found." });
        }
        if (
          vote.phase === "expired" ||
          (vote.phase === "registration" && deadlinePassed(vote.deadline))
        ) {
          return reply
            .code(409)
            .send({ message: "The voting deadline has passed." });
        }
        // Older registrations may have been saved before credential validation.
        if (vote.phase === "registration") {
          const invalid = Object.entries(vote.commitments).find(
            ([, commitment]) =>
              !fundingVoteCommitment.safeParse(commitment).success,
          );
          if (invalid) {
            return reply.code(409).send({
              message: `Reset the invalid credential for ${invalid[0]} before opening voting.`,
            });
          }
        }
        const updated = {
          ...vote,
          phase: "preparing" as const,
          revision: vote.revision + 1,
        };
        if (
          vote.phase === "registration" &&
          !(await saveFundingVote(voteDb, updated, vote.revision))
        ) {
          continue;
        }
        await notifyFundingVote(updated, "prepare");
        return reply.code(202).send(await presentFundingVote(updated, []));
      }
      return reply
        .code(409)
        .send({ message: "The roster changed. Please retry." });
    }),
  );

  router.post(
    "/:voteId/restart",
    {
      schema: schema([manager], {
        params: fundingVoteId,
        body: fundingVoteCreate.pick({ deadline: true }),
      }),
      onRequest: fastify.authorizeFromSchema,
    },
    assertAuthenticated(async (request, reply) => {
      const { deadline } = request.body;
      if (deadlinePassed(deadline)) {
        return reply.code(400).send({ message: "Choose a future cutoff." });
      }
      const { voteId } = request.params;
      const nextId = replacementVoteIdFor(voteId);
      for (let attempt = 0; attempt < 6; attempt++) {
        const vote = await readFundingVote(voteDb, voteId);
        if (!vote) {
          return reply.code(404).send({ message: "Vote not found." });
        }
        if (vote.phase === "registration") {
          if (!deadlinePassed(vote.deadline)) {
            return reply
              .code(409)
              .send({ message: "Registration has not expired." });
          }
          const expired = {
            ...vote,
            phase: "expired" as const,
            revision: vote.revision + 1,
          };
          if (!(await saveFundingVote(voteDb, expired, vote.revision))) {
            continue;
          }
        } else if (
          vote.phase === "preparing" &&
          (await authorityStatus(vote))?.phase !== "expired"
        ) {
          return reply.code(409).send({
            message: "Only a vote that expired before opening can restart.",
          });
        }
        const next: StoredFundingVote = {
          voteId: nextId,
          authorityId: randomUUID(),
          restartedFrom: voteId,
          title: vote.title,
          description: vote.description,
          rule: vote.rule,
          organizations: vote.organizations,
          createdBy: request.username,
          createdAt: new Date().toISOString(),
          deadline,
          commitments: {},
          revision: 0,
          phase: "registration",
        };
        if (await saveFundingVote(voteDb, next)) {
          return reply.code(201).send(await presentFundingVote(next, []));
        }
        const existing = await readFundingVote(voteDb, nextId);
        if (existing) {
          return reply.send(await presentFundingVote(existing, []));
        }
      }
      return reply
        .code(409)
        .send({ message: "The vote changed. Please retry." });
    }),
  );

  router.post(
    "/:voteId/close",
    {
      schema: schema([manager], { params: fundingVoteId }),
      onRequest: fastify.authorizeFromSchema,
    },
    assertAuthenticated(async (request, reply) => {
      const vote = await readFundingVote(voteDb, request.params.voteId);
      if (!vote) {
        return reply.code(404).send({ message: "Vote not found." });
      }
      const status = await authorityStatus(vote);
      if (!status || status.phase === "expired") {
        return reply.code(409).send({ message: "Voting has not opened." });
      }
      await notifyFundingVote(vote, "close");
      return reply.code(202).send(await presentFundingVote(vote, []));
    }),
  );
};

export default voteRoutes;
