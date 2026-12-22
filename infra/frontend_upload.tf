locals {
  frontend_mime_types = {
    html = "text/html; charset=utf-8"
    css  = "text/css; charset=utf-8"
    js   = "text/javascript; charset=utf-8"
    json = "application/json"
    svg  = "image/svg+xml"
    png  = "image/png"
    ico  = "image/x-icon"
    txt  = "text/plain; charset=utf-8"
  }

  frontend_config_js = "window.VAULT_CONFIG = Object.freeze(${jsonencode(local.frontend_config)});\n"
}

resource "aws_s3_object" "frontend_files" {
  for_each = setsubtract(fileset(var.frontend_dir, "**"), ["config.js", "config.example.js"])

  bucket        = aws_s3_bucket.frontend.id
  key           = each.value
  source        = "${var.frontend_dir}/${each.value}"
  etag          = filemd5("${var.frontend_dir}/${each.value}")
  content_type  = lookup(local.frontend_mime_types, lower(try(element(reverse(split(".", each.value)), 0), "")), "application/octet-stream")
  cache_control = endswith(lower(each.value), ".html") ? "no-cache" : "public, max-age=300"
}

resource "aws_s3_object" "share_short_route" {
  bucket        = aws_s3_bucket.frontend.id
  key           = "s"
  source        = "${var.frontend_dir}/share.html"
  etag          = filemd5("${var.frontend_dir}/share.html")
  content_type  = "text/html; charset=utf-8"
  cache_control = "no-cache"
}

resource "aws_s3_object" "config_js" {
  bucket        = aws_s3_bucket.frontend.id
  key           = "config.js"
  content       = local.frontend_config_js
  content_type  = "text/javascript; charset=utf-8"
  cache_control = "no-cache"
  etag          = md5(local.frontend_config_js)
}
