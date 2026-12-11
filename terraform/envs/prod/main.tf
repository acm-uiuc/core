terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.44.0"
    }
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "5.27.0"
    }
  }

  required_version = ">= 1.2"

  backend "s3" {
    bucket       = "298118738376-terraform-state"
    key          = "infra-core-api"
    region       = "us-east-2"
    use_lockfile = true
  }
}

provider "cloudflare" {}


provider "aws" {
  allowed_account_ids = ["298118738376"]
  region              = "us-east-2"
  default_tags {
    tags = {
      project           = var.ProjectId
      terraform_managed = true
    }
  }
}

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

locals {
  primary_bucket_prefix = "${data.aws_caller_identity.current.account_id}-${data.aws_region.current.region}"
  queue_arns = {
    main = module.sqs_queues.main_queue_arn
    sqs  = module.sqs_queues.sales_email_queue_arn
  }
  queue_arns_usw2 = {
    main = module.sqs_queues_usw2.main_queue_arn
    sqs  = module.sqs_queues_usw2.sales_email_queue_arn
  }
  DynamoReplicationRegions = toset(["us-west-2"])
  deployment_env           = "prod"
}

data "cloudflare_account_api_token_permission_groups_list" "account_settings_write" {
  account_id = var.CloudflareAccountId
  name       = "Account%20Settings%20Write"
  scope      = "com.cloudflare.api.account"
}

resource "cloudflare_account_token" "infra_core_member_sync" {
  account_id = var.CloudflareAccountId
  name       = "infra-core-api member sync"
  policies = [{
    effect            = "allow"
    permission_groups = [{ id = one(data.cloudflare_account_api_token_permission_groups_list.account_settings_write.result).id }]
    resources         = jsonencode({ "com.cloudflare.api.account.${var.CloudflareAccountId}" = "*" })
  }]
}

resource "aws_ssm_parameter" "cloudflare_infra_team_group_id" {
  for_each = toset(["us-east-2", "us-west-2"])
  region   = each.value
  name     = "/infra-core-api/cloudflare_infra_team_group_id"
  type     = "String"
  value    = var.CloudflareInfraTeamGroupId
}

resource "aws_ssm_parameter" "cloudflare_member_config" {
  for_each = toset(["us-east-2", "us-west-2"])
  region   = each.value
  name     = "/infra-core-api/cloudflare_member_config"
  type     = "SecureString"
  value = jsonencode({
    account_id = var.CloudflareAccountId
    api_token  = cloudflare_account_token.infra_core_member_sync.value
    role_ids   = sort(tolist(var.CloudflareMemberRoleIds))
  })
}

module "sqs_queues" {
  region                        = "us-east-2"
  source                        = "../../modules/sqs"
  resource_prefix               = var.ProjectId
  core_sqs_consumer_lambda_name = module.lambdas.core_sqs_consumer_lambda_name
}

module "dynamo" {
  source             = "../../modules/dynamo"
  ProjectId          = var.ProjectId
  ReplicationRegions = local.DynamoReplicationRegions
}

module "origin_verify" {
  source    = "../../modules/origin_verify"
  ProjectId = var.ProjectId
}

module "alarms" {
  source                          = "../../modules/alarms"
  priority_sns_arn                = var.PrioritySNSAlertArn
  resource_prefix                 = var.ProjectId
  main_cloudfront_distribution_id = module.frontend.main_cloudfront_distribution_id
  standard_sns_arn                = var.GeneralSNSAlertArn
  all_lambdas = toset([
    module.lambdas.core_api_lambda_name,
    module.lambdas.core_sqs_consumer_lambda_name,
    module.archival.dynamo_archival_lambda_name
  ])
  performance_noreq_lambdas = toset([module.lambdas.core_api_lambda_name])
  archival_firehose_stream  = module.archival.firehose_stream_name
}

module "archival" {
  depends_on       = [module.dynamo]
  source           = "../../modules/archival"
  ProjectId        = var.ProjectId
  RunEnvironment   = "dev"
  BucketPrefix     = local.primary_bucket_prefix
  LogRetentionDays = var.LogRetentionDays
  MonitorTables    = ["${var.ProjectId}-audit-log", "${var.ProjectId}-events", "${var.ProjectId}-room-requests", "${var.ProjectId}-funding-requests", "${var.ProjectId}-funding-requests-status"]
  TableDeletionDays = tomap({
    "${var.ProjectId}-audit-log" : 1460,
    "${var.ProjectId}-room-requests" : 730
    "${var.ProjectId}-funding-requests" : 730
    "${var.ProjectId}-funding-requests-status" : 730
    # events are held forever as a cool historical archive - if no one reads them it shouldn't cost us much.
  })
}

module "lambdas" {
  depends_on                       = [aws_ssm_parameter.cloudflare_infra_team_group_id, aws_ssm_parameter.cloudflare_member_config]
  region                           = "us-east-2"
  source                           = "../../modules/lambdas"
  ProjectId                        = var.ProjectId
  RunEnvironment                   = local.deployment_env
  CurrentOriginVerifyKey           = module.origin_verify.current_origin_verify_key
  PreviousOriginVerifyKey          = module.origin_verify.previous_origin_verify_key
  PreviousOriginVerifyKeyExpiresAt = module.origin_verify.previous_invalid_time
  LogRetentionDays                 = var.LogRetentionDays
  EmailDomain                      = var.EmailDomain
  AdditionalIamPolicies            = { assets : module.assets.access_policy_arn }
  VendingIotPublishRoleArn         = var.VendingIotPublishRoleArn
}

module "frontend" {
  source       = "../../modules/frontend"
  BucketPrefix = local.primary_bucket_prefix
  CoreLambdaHost = {
    "us-east-2" = module.lambdas.core_function_url
    "us-west-2" = module.lambdas_usw2.core_function_url
  }
  CurrentActiveRegion        = var.current_active_region
  OriginVerifyKey            = module.origin_verify.current_origin_verify_key
  ProjectId                  = var.ProjectId
  CoreCertificateArn         = var.CoreCertificateArn
  CorePublicDomain           = var.CorePublicDomain
  IcalPublicDomain           = var.IcalPublicDomain
  LinkryPublicDomains        = [var.LinkryPublicDomain, "acm.gg"]
  LinkryCertificateArn       = var.LinkryCertificateArn
  LinkryEdgeFunctionArn      = module.lambdas.linkry_redirect_function_arn
  InvoicePaymentPublicDomain = var.InvoicePaymentPublicDomain
  InvoicePaymentCertificate  = var.LinkryCertificateArn
}

module "assets" {
  source                   = "../../modules/assets"
  ProjectId                = var.ProjectId
  BucketAllowedCorsOrigins = ["https://${var.CorePublicDomain}"]
  CoreAssetsPublicDomain   = var.CoreAssetsPublicDomain
  CoreCertificateArn       = var.CoreCertificateArn
}

resource "aws_lambda_event_source_mapping" "queue_consumer" {
  region                  = "us-east-2"
  depends_on              = [module.lambdas, module.sqs_queues]
  for_each                = local.queue_arns
  batch_size              = 5
  event_source_arn        = each.value
  function_name           = module.lambdas.core_sqs_consumer_lambda_arn
  function_response_types = ["ReportBatchItemFailures"]
}

// Multi-Region Failover: us-west-2

module "lambdas_usw2" {
  depends_on                       = [aws_ssm_parameter.cloudflare_infra_team_group_id, aws_ssm_parameter.cloudflare_member_config]
  region                           = "us-west-2"
  source                           = "../../modules/lambdas"
  ProjectId                        = var.ProjectId
  RunEnvironment                   = local.deployment_env
  CurrentOriginVerifyKey           = module.origin_verify.current_origin_verify_key
  PreviousOriginVerifyKey          = module.origin_verify.previous_origin_verify_key
  PreviousOriginVerifyKeyExpiresAt = module.origin_verify.previous_invalid_time
  LogRetentionDays                 = var.LogRetentionDays
  EmailDomain                      = var.EmailDomain
  AdditionalIamPolicies            = { assets : module.assets.access_policy_arn }
  VendingIotPublishRoleArn         = var.VendingIotPublishRoleArn
}

module "sqs_queues_usw2" {
  region                        = "us-west-2"
  depends_on                    = [module.lambdas_usw2]
  source                        = "../../modules/sqs"
  resource_prefix               = var.ProjectId
  core_sqs_consumer_lambda_name = module.lambdas_usw2.core_sqs_consumer_lambda_name
}

resource "aws_lambda_event_source_mapping" "queue_consumer_usw2" {
  region                  = "us-west-2"
  depends_on              = [module.lambdas_usw2, module.sqs_queues_usw2]
  for_each                = local.queue_arns_usw2
  batch_size              = 5
  event_source_arn        = each.value
  function_name           = module.lambdas_usw2.core_sqs_consumer_lambda_arn
  function_response_types = ["ReportBatchItemFailures"]
}


// This section last: moved records into modules
moved {
  from = aws_dynamodb_table.app_audit_log
  to   = module.dynamo.aws_dynamodb_table.app_audit_log
}

moved {
  from = aws_dynamodb_table.membership_provisioning_log
  to   = module.dynamo.aws_dynamodb_table.membership_provisioning_log
}


moved {
  from = aws_dynamodb_table.api_keys
  to   = module.dynamo.aws_dynamodb_table.api_keys
}

moved {
  from = aws_dynamodb_table.room_requests
  to   = module.dynamo.aws_dynamodb_table.room_requests
}

moved {
  from = aws_dynamodb_table.room_requests_status
  to   = module.dynamo.aws_dynamodb_table.room_requests_status
}

moved {
  from = aws_dynamodb_table.external_membership
  to   = module.dynamo.aws_dynamodb_table.external_membership
}

moved {
  from = aws_dynamodb_table.iam_group_roles
  to   = module.dynamo.aws_dynamodb_table.iam_group_roles
}

moved {
  from = aws_dynamodb_table.iam_user_roles
  to   = module.dynamo.aws_dynamodb_table.iam_user_roles
}

moved {
  from = aws_dynamodb_table.events
  to   = module.dynamo.aws_dynamodb_table.events
}

moved {
  from = aws_dynamodb_table.stripe_links
  to   = module.dynamo.aws_dynamodb_table.stripe_links
}

moved {
  from = aws_dynamodb_table.linkry_records
  to   = module.dynamo.aws_dynamodb_table.linkry_records
}


moved {
  from = aws_dynamodb_table.cache
  to   = module.dynamo.aws_dynamodb_table.cache
}
