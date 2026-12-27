variable "region" {
  type    = string
  default = "us-west-2"
}
variable "kubernetes_version" {
  type        = string
  default     = "1.34"
  description = "Keep this on a version in standard support."
}
variable "instance_types" {
  type    = list(string)
  default = ["m7g.large"]
}
variable "admin_cidrs" {
  type        = list(string)
  description = "Addresses that may reach the Kubernetes API, for example [\"203.0.113.7/32\"]."
  validation {
    condition     = length(var.admin_cidrs) > 0 && !contains(var.admin_cidrs, "0.0.0.0/0")
    error_message = "List your own addresses. The API must not be open to everyone."
  }
}
variable "deploy_role_arn" {
  type        = string
  description = "deploy_role output of the base stack."
}
variable "admin_password_hash" {
  type        = string
  sensitive   = true
  description = "bcrypt hash of the dashboard admin password."
}
variable "keep_data" {
  type        = bool
  default     = false
  description = "Protect the database from deletion."
}
