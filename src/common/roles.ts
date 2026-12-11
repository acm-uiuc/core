import { OrganizationId } from "@acm-uiuc/js-shared";

export const runEnvironments = ["dev", "prod"] as const;
export type RunEnvironment = (typeof runEnvironments)[number];
export const META_ROLE_PREFIX = "__metaRole:";

export enum BaseRoles {
  EVENTS_MANAGER = "manage:events",
  RSVP_MANAGER = "manage:rsvps",
  RSVP_VIEWER = "view:rsvps",
  RSVP_SCANNER = "scan:rsvps",
  TICKETS_SCANNER = "scan:tickets",
  TICKETS_MANAGER = "manage:tickets",
  IAM_ADMIN = "admin:iam",
  IAM_INVITE_ONLY = "invite:iam",
  LINKS_MANAGER = "manage:links",
  LINKS_ADMIN = "admin:links",
  STRIPE_LINK_CREATOR = "create:stripeLink",
  STRIPE_LINK_ADMIN = "admin:stripeLink",
  ROOM_REQUEST_VIEW_ALL = "admin:roomRequest",
  ROOM_REQUEST_ADMIN = "viewAll:roomRequest",
  ROOM_REQUEST_CREATE = "create:roomRequest",
  ROOM_REQUEST_UPDATE = "update:roomRequest",
  AUDIT_LOG_VIEWER = "view:auditLog",
  MANAGE_ORG_API_KEYS = "manage:orgApiKey",
  VIEW_INTERNAL_MEMBERSHIP_LIST = "view:internalMembershipList",
  VIEW_EXTERNAL_MEMBERSHIP_LIST = "view:externalMembershipList",
  MANAGE_EXTERNAL_MEMBERSHIP_LIST = "manage:externalMembershipList",
  ALL_ORG_MANAGER = "manage:orgDefinitions",
  VIEW_USER_INFO = "view:userInfo",
  STORE_MANAGER = "manage:store",
  STORE_FULFILLMENT = "fulfill:store",
  FUNDING_REQUEST_VIEW_ALL = "viewAll:fundingRequest",
  FUNDING_REQUEST_ADMIN = "admin:fundingRequest",
}

export enum MetaRoles {
  AT_LEAST_ONE_ORG_MANAGER = `${META_ROLE_PREFIX}manage:someOrg`,
}

export const AppRoles = { ...BaseRoles, ...MetaRoles } as const;
export type AppRoles = BaseRoles | MetaRoles;
export const orgRoles = ["LEAD", "MEMBER"] as const;
export type OrgRole = (typeof orgRoles)[number];
export type OrgRoleDefinition = {
  org: OrganizationId;
  role: OrgRole;
};

export const allAppRoles = Object.values(BaseRoles).filter(
  (value) => typeof value === "string",
);

export const AppRoleHumanMapper: Record<AppRoles, string> = {
  [AppRoles.EVENTS_MANAGER]: "Events Manager",
  [AppRoles.RSVP_MANAGER]: "RSVPs Manager",
  [AppRoles.RSVP_VIEWER]: "RSVPs Viewer",
  [AppRoles.RSVP_SCANNER]: "RSVPs Scanner",
  [AppRoles.TICKETS_SCANNER]: "Tickets Scanner",
  [AppRoles.TICKETS_MANAGER]: "Tickets Manager",
  [AppRoles.IAM_ADMIN]: "IAM Admin",
  [AppRoles.IAM_INVITE_ONLY]: "IAM Inviter",
  [AppRoles.LINKS_MANAGER]: "Links Manager",
  [AppRoles.LINKS_ADMIN]: "Links Admin",
  [AppRoles.STRIPE_LINK_CREATOR]: "Stripe Link Creator",
  [AppRoles.STRIPE_LINK_ADMIN]: "Stripe Link Admin",
  [AppRoles.ROOM_REQUEST_CREATE]: "Room Request Creator",
  [AppRoles.ROOM_REQUEST_UPDATE]: "Room Request Updater",
  [AppRoles.ROOM_REQUEST_ADMIN]: "Room Request Admin",
  [AppRoles.ROOM_REQUEST_VIEW_ALL]: "All Room Request Viewer",
  [AppRoles.AUDIT_LOG_VIEWER]: "Audit Log Viewer",
  [AppRoles.MANAGE_ORG_API_KEYS]: "Org API Keys Manager",
  [AppRoles.VIEW_INTERNAL_MEMBERSHIP_LIST]: "Internal Membership List Viewer",
  [AppRoles.VIEW_EXTERNAL_MEMBERSHIP_LIST]: "External Membership List Viewer",
  [AppRoles.MANAGE_EXTERNAL_MEMBERSHIP_LIST]:
    "External Membership List Manager",
  [AppRoles.ALL_ORG_MANAGER]: "Organization Definition Manager",
  [AppRoles.AT_LEAST_ONE_ORG_MANAGER]: "Manager of at least one org",
  [AppRoles.VIEW_USER_INFO]: "User Information Viewer",
  [AppRoles.STORE_MANAGER]: "Store Manager",
  [AppRoles.STORE_FULFILLMENT]: "Store Fulfillment",
  [AppRoles.FUNDING_REQUEST_VIEW_ALL]: "All Funding Request Viewer",
  [AppRoles.FUNDING_REQUEST_ADMIN]: "Funding Request Admin (Treasurer)",
};
