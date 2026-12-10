data "archive_file" "package" {
  type        = "zip"
  source_dir  = "${path.module}/../../../dist/fundingVote"
  output_path = "${path.module}/../../../dist/terraform/funding-vote.zip"
}

data "aws_region" "current" {}
data "aws_partition" "current" {}
data "aws_caller_identity" "current" {}

resource "aws_dynamodb_table" "core" {
  name                        = "${var.name}-core"
  billing_mode                = "PAY_PER_REQUEST"
  deletion_protection_enabled = true
  hash_key                    = "voteId"

  attribute {
    name = "voteId"
    type = "S"
  }
}

resource "aws_dynamodb_table" "authority" {
  name                        = "${var.name}-authority"
  billing_mode                = "PAY_PER_REQUEST"
  deletion_protection_enabled = true
  hash_key                    = "id"

  attribute {
    name = "id"
    type = "S"
  }
}

resource "aws_s3_bucket" "files" {
  bucket_prefix = "${var.name}-"

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_public_access_block" "files" {
  bucket                  = aws_s3_bucket.files.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket" "access_logs" {
  bucket_prefix = "${var.name}-logs-"

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_public_access_block" "access_logs" {
  bucket                  = aws_s3_bucket.access_logs.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_policy" "files" {
  bucket = aws_s3_bucket.files.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyInsecureTransport"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [aws_s3_bucket.files.arn, "${aws_s3_bucket.files.arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
}

resource "aws_s3_bucket_policy" "access_logs" {
  bucket = aws_s3_bucket.access_logs.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.access_logs.arn, "${aws_s3_bucket.access_logs.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false", "aws:PrincipalIsAWSService" = "false" } }
      },
      {
        Sid       = "AllowVotingBucketLogDelivery"
        Effect    = "Allow"
        Principal = { Service = "logging.s3.amazonaws.com" }
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.access_logs.arn}/files/*"
        Condition = {
          ArnLike      = { "aws:SourceArn" = aws_s3_bucket.files.arn }
          StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
        }
      }
    ]
  })
}

resource "aws_s3_bucket_logging" "files" {
  bucket        = aws_s3_bucket.files.id
  target_bucket = aws_s3_bucket.access_logs.id
  target_prefix = "files/"

  depends_on = [aws_s3_bucket_policy.access_logs]
}

resource "aws_s3_bucket_lifecycle_configuration" "access_logs" {
  bucket = aws_s3_bucket.access_logs.id
  rule {
    id     = "expire-access-logs"
    status = "Enabled"
    filter {
      prefix = "files/"
    }
    expiration {
      days = 30
    }
  }
}

resource "aws_s3_bucket_cors_configuration" "files" {
  bucket = aws_s3_bucket.files.id

  cors_rule {
    allowed_methods = ["GET"]
    allowed_origins = var.browser_origins
    allowed_headers = ["*"]
    max_age_seconds = 300
  }
}

resource "aws_sqs_queue" "dead_letter" {
  name                      = "${var.name}-dead-letter"
  message_retention_seconds = 1209600
}

resource "aws_sqs_queue" "jobs" {
  name                       = "${var.name}-jobs"
  visibility_timeout_seconds = 1080
  sqs_managed_sse_enabled    = true
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dead_letter.arn
    maxReceiveCount     = 5
  })
}

resource "aws_iam_role" "authority" {
  name_prefix = "${var.name}-"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "logs" {
  role       = aws_iam_role.authority.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "authority" {
  role = aws_iam_role.authority.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:Scan"]
        Resource = aws_dynamodb_table.authority.arn
      },
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject"]
        Resource = "${aws_s3_bucket.files.arn}/*"
      },
      {
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes", "sqs:SendMessage"]
        Resource = aws_sqs_queue.jobs.arn
      }
    ]
  })
}

locals {
  variables = {
    VOTE_STATE_TABLE           = aws_dynamodb_table.authority.name
    VOTE_FILES_BUCKET          = aws_s3_bucket.files.id
    VOTE_S3_ENDPOINT           = "https://s3.${data.aws_region.current.region}.${data.aws_partition.current.dns_suffix}"
    VOTE_JOBS_QUEUE            = aws_sqs_queue.jobs.url
    FUNDING_VOTE_NATIVE_BINARY = "/var/task/voting-core"
  }
}

resource "aws_lambda_function" "authority" {
  for_each = {
    intake = "service.public_handler"
    worker = "service.worker_handler"
  }

  function_name    = "${var.name}-${each.key}"
  role             = aws_iam_role.authority.arn
  runtime          = "python3.13"
  architectures    = ["arm64"]
  handler          = each.value
  filename         = data.archive_file.package.output_path
  source_code_hash = data.archive_file.package.output_base64sha256
  memory_size      = 3072
  timeout          = each.key == "worker" ? 180 : 30

  environment {
    variables = local.variables
  }
}

resource "aws_lambda_function_url" "intake" {
  function_name      = aws_lambda_function.authority["intake"].function_name
  authorization_type = "NONE"

  cors {
    allow_headers = ["content-type"]
    allow_methods = ["GET", "POST"]
    allow_origins = var.browser_origins
    max_age       = 300
  }
}

resource "aws_lambda_event_source_mapping" "jobs" {
  event_source_arn        = aws_sqs_queue.jobs.arn
  function_name           = aws_lambda_function.authority["worker"].arn
  batch_size              = 1
  function_response_types = ["ReportBatchItemFailures"]
  depends_on              = [aws_iam_role_policy.authority]
}

resource "aws_cloudwatch_event_rule" "due" {
  name                = "${var.name}-due"
  schedule_expression = "rate(1 minute)"
}

resource "aws_cloudwatch_event_target" "due" {
  rule = aws_cloudwatch_event_rule.due.name
  arn  = aws_lambda_function.authority["worker"].arn
}

resource "aws_lambda_permission" "due" {
  statement_id  = "CheckCutoffs"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.authority["worker"].function_name
  principal     = "events.amazonaws.com"
  # EventBridge invokes Lambda with the rule ARN and does not support SourceAccount here.
  source_arn = aws_cloudwatch_event_rule.due.arn
}

resource "aws_iam_policy" "core" {
  name_prefix = "${var.name}-core-"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:Scan"]
        Resource = aws_dynamodb_table.core.arn
      },
      {
        Effect   = "Allow"
        Action   = ["sqs:SendMessage"]
        Resource = aws_sqs_queue.jobs.arn
      }
    ]
  })
}

output "core_policy" {
  value = aws_iam_policy.core.arn
}

output "core_environment" {
  value = {
    FUNDING_VOTE_REGION        = data.aws_region.current.region
    FUNDING_VOTE_CORE_TABLE    = aws_dynamodb_table.core.name
    FUNDING_VOTE_JOBS_QUEUE    = aws_sqs_queue.jobs.url
    FUNDING_VOTE_AUTHORITY_URL = aws_lambda_function_url.intake.function_url
  }
}
