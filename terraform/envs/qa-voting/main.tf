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
    key          = "infra-core-api-voting"
    region       = "us-east-2"
    use_lockfile = true
  }
}

variable "ProjectId" {
  type    = string
  default = "infra-core-api"
}

variable "CorePublicDomain" {
  type    = string
  default = "core.aws.qa.acmuiuc.org"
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

module "funding_vote" {
  source          = "../../modules/funding_vote"
  name            = "${var.ProjectId}-vote"
  browser_origins = ["https://${var.CorePublicDomain}", "http://localhost:5173", "http://127.0.0.1:5173"]
}

output "funding_vote" {
  value = {
    core_policy      = module.funding_vote.core_policy
    core_environment = module.funding_vote.core_environment
  }
}
