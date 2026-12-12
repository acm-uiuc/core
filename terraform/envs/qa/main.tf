terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.44.0"
    }
  }

  required_version = ">= 1.10"

  backend "s3" {
    bucket       = "427040638965-terraform-state"
    key          = "infra-core-api"
    region       = "us-east-2"
    use_lockfile = true
  }
}


provider "aws" {
  allowed_account_ids = ["427040638965"]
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



module "sqs_queues" {
  region                        = "us-east-2"
  depends_on                    = [module.lambdas]
  source                        = "../../modules/sqs"
  resource_prefix               = var.ProjectId
  core_sqs_consumer_lambda_name = module.lambdas.core_sqs_consumer_lambda_name
}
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
  deployment_env           = "dev"
  voting_test_environment = {
    FUNDING_VOTE_TESTER_EMAIL = "tairanm2@illinois.edu"
  }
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
  RunEnvironment   = local.deployment_env
  LogRetentionDays = var.LogRetentionDays
  MonitorTables    = ["${var.ProjectId}-audit-log", "${var.ProjectId}-events", "${var.ProjectId}-room-requests", "${var.ProjectId}-funding-requests", "${var.ProjectId}-funding-requests-status"]
  BucketPrefix     = local.primary_bucket_prefix
  TableDeletionDays = tomap({
    "${var.ProjectId}-audit-log" : 15,
    "${var.ProjectId}-room-requests" : 15
    "${var.ProjectId}-funding-requests" : 15
    "${var.ProjectId}-funding-requests-status" : 15
    "${var.ProjectId}-events" : 15
    // We delete pretty quickly in QA
  })
}


module "certificateIssuer" {
  source           = "../../modules/certificateIssuer"
  ProjectId        = var.ProjectId
  RunEnvironment   = local.deployment_env
  PrimaryRegion    = "us-east-2"
  SecondaryRegions = toset(["us-west-2"])
}

# The QA deployment script stops if voting resources reappear in shared state.
removed {
  from = module.funding_vote

  lifecycle {
    destroy = false
  }
}

module "lambdas" {
  region                           = "us-east-2"
  source                           = "../../modules/lambdas"
  ProjectId                        = var.ProjectId
  RunEnvironment                   = local.deployment_env
  CurrentOriginVerifyKey           = module.origin_verify.current_origin_verify_key
  PreviousOriginVerifyKey          = module.origin_verify.previous_origin_verify_key
  PreviousOriginVerifyKeyExpiresAt = module.origin_verify.previous_invalid_time
  LogRetentionDays                 = var.LogRetentionDays
  EmailDomain                      = var.EmailDomain
  AdditionalIamPolicies            = { assets : module.assets.access_policy_arn, certIssuer : module.certificateIssuer.kms_sign_policy_arn, fundingVote : var.funding_vote.core_policy }
  AdditionalApiEnvironment         = merge(var.funding_vote.core_environment, local.voting_test_environment)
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
  LinkryPublicDomains        = [var.LinkryPublicDomain]
  LinkryEdgeFunctionArn      = module.lambdas.linkry_redirect_function_arn
  LinkryCertificateArn       = var.LinkryCertificateArn
  InvoicePaymentPublicDomain = var.InvoicePaymentPublicDomain
  InvoicePaymentCertificate  = var.CoreCertificateArn
}

module "assets" {
  source                   = "../../modules/assets"
  ProjectId                = var.ProjectId
  BucketAllowedCorsOrigins = ["https://${var.CorePublicDomain}", "http://localhost:5173"]
  CoreAssetsPublicDomain   = var.CoreAssetsPublicDomain
  CoreCertificateArn       = var.CoreCertificateArn
}



// Multi-Region Failover: US-West-2

module "lambdas_usw2" {
  region                           = "us-west-2"
  source                           = "../../modules/lambdas"
  ProjectId                        = var.ProjectId
  RunEnvironment                   = local.deployment_env
  CurrentOriginVerifyKey           = module.origin_verify.current_origin_verify_key
  PreviousOriginVerifyKey          = module.origin_verify.previous_origin_verify_key
  PreviousOriginVerifyKeyExpiresAt = module.origin_verify.previous_invalid_time
  LogRetentionDays                 = var.LogRetentionDays
  EmailDomain                      = var.EmailDomain
  AdditionalIamPolicies            = { assets : module.assets.access_policy_arn, certIssuer : module.certificateIssuer.kms_sign_policy_arn, fundingVote : var.funding_vote.core_policy }
  AdditionalApiEnvironment         = merge(var.funding_vote.core_environment, local.voting_test_environment)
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

resource "aws_kms_key_policy" "signer" {
  for_each = module.certificateIssuer.kms_key_ids
  key_id   = each.value
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AllowRootAccess"
        Effect = "Allow"
        Principal = {
          AWS = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root"
        }
        Action   = "*"
        Resource = "*"
      },
      {
        Sid    = "AllowApiLambdaUse"
        Effect = "Allow"
        Principal = {
          AWS = tolist(toset([
            module.lambdas.core_api_execution_role_arn,
            module.lambdas_usw2.core_api_execution_role_arn
          ]))
        }
        Action = [
          "kms:Sign",
          "kms:GetPublicKey"
        ]
        Resource = "*"
      }
    ]
  })
}

// QA only - setup Route 53 records
resource "aws_route53_record" "frontend" {
  for_each = toset(["A", "AAAA"])
  zone_id  = "Z04502822NVIA85WM2SML"
  type     = each.key
  name     = var.CorePublicDomain
  alias {
    name                   = module.frontend.main_cloudfront_domain_name
    zone_id                = "Z2FDTNDATAQYW2"
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "ical" {
  for_each = toset(["A", "AAAA"])
  zone_id  = "Z04502822NVIA85WM2SML"
  type     = each.key
  name     = var.IcalPublicDomain
  alias {
    name                   = module.frontend.ical_cloudfront_domain_name
    zone_id                = "Z2FDTNDATAQYW2"
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "linkry" {
  for_each = toset(["A", "AAAA"])
  zone_id  = "Z04502822NVIA85WM2SML"
  type     = each.key
  name     = var.LinkryPublicDomain
  alias {
    name                   = module.frontend.linkry_cloudfront_domain_name
    zone_id                = "Z2FDTNDATAQYW2"
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "linkry_wildcard" {
  for_each = toset(["A", "AAAA"])
  zone_id  = "Z04502822NVIA85WM2SML"
  type     = each.key
  name     = "*.${var.LinkryPublicDomain}"
  alias {
    name                   = module.frontend.linkry_cloudfront_domain_name
    zone_id                = "Z2FDTNDATAQYW2"
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "invoice_pay" {
  for_each = toset(["A", "AAAA"])
  zone_id  = "Z04502822NVIA85WM2SML"
  type     = each.key
  name     = var.InvoicePaymentPublicDomain
  alias {
    name                   = module.frontend.invoice_pay_domain_name
    zone_id                = "Z2FDTNDATAQYW2"
    evaluate_target_health = false
  }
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

output "funding_vote_intake_url" {
  value = var.funding_vote.core_environment.FUNDING_VOTE_AUTHORITY_URL
}

output "funding_vote_jobs_queue_url" {
  value = var.funding_vote.core_environment.FUNDING_VOTE_JOBS_QUEUE
}
