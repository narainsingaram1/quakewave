output "cluster_name" { value = module.eks.cluster_name }
output "kubeconfig" { value = "aws eks update-kubeconfig --region ${var.region} --name ${module.eks.cluster_name}" }
output "database" { value = aws_db_instance.main.address }
