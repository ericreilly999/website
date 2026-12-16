output "plan_role_arn" {
  description = "Value for TF_PLAN_ROLE_ARN in the plan GitHub environment (default mgmt-plan)."
  value       = aws_iam_role.plan.arn
}

output "apply_role_arn" {
  description = "Value for TF_APPLY_ROLE_ARN in the apply GitHub environment (default production)."
  value       = aws_iam_role.apply.arn
}

output "oidc_provider_arn" {
  value = local.oidc_provider_arn
}

output "forwarder_permissions_boundary_arn" {
  description = "The mail_forwarder module must set this as permissions_boundary on its Lambda role. Null when the boundary is not required."
  value       = var.require_forwarder_permissions_boundary ? aws_iam_policy.forwarder_boundary[0].arn : null
}
