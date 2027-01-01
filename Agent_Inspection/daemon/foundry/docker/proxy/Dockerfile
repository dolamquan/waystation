# The only way out of an agent's network. Build from the docker/ folder.
FROM alpine:3.22
COPY ca/ /tmp/ca/
RUN for cert in /tmp/ca/*.crt; do if [ -f "$cert" ]; then cat "$cert" >> /etc/ssl/certs/ca-certificates.crt; fi; done
RUN apk add --no-cache squid
COPY proxy/*.conf /etc/squid/
RUN squid -k parse -f /etc/squid/agent.conf && squid -k parse -f /etc/squid/setup.conf
USER squid
CMD ["squid", "-N", "-f", "/etc/squid/setup.conf"]
