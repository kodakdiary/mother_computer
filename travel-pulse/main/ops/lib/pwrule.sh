# パスワードの決まり（1か所。12/9 藤原さんの決定で 指定のパスワードの形を通すため、12文字・記号必須から緩めた）
# Cognito の password_policy（infra/modules/app-env/cognito.tf）と同じにする。変えるときは両方を同じ PR で
PW_RULE_TEXT="10文字以上・大文字・小文字・数字を含む"
pw_rule_ok() {
  local p=$1
  [ ${#p} -ge 10 ] && [[ "$p" =~ [A-Z] ]] && [[ "$p" =~ [a-z] ]] && [[ "$p" =~ [0-9] ]]
}
